import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { UserContext } from '../../common/decorators/current-user.decorator';
import { AtualizarUsuarioDto, DepartamentoDto, UsuarioDto } from './auth.dto';
import { PERMISSOES } from './auth.decorators';
import { hashSenha } from './senhas';

const usuarioPublico = { id: true, idEmpresa: true, username: true, ativo: true, pessoaId: true, departamentoId: true, pessoa: { select: { nome: true, email: true } }, permissoes: { include: { permissao: true } } } satisfies Prisma.UsuarioSelect;

// O padrão do Prisma é 5000 ms (timeout) e 2000 ms (maxWait). Em ambiente com latência
// maior até o banco (ex.: Render), e com o lock da empresa serializando requisições
// concorrentes, 5s é apertado. maxWait = tempo máximo esperando uma conexão do pool;
// timeout = tempo máximo de duração da transação depois de iniciada.
const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 };

@Injectable()
export class AcessosService {
  // Promise memorizada: o catálogo de permissões só precisa ser sincronizado uma vez por processo.
  private catalogoGarantido?: Promise<void>;

  constructor(private readonly prisma: PrismaService) {}
  catalogo() { return PERMISSOES; }
  departamentos(user: UserContext) {
    return this.prisma.departamento.findMany({ where: { idEmpresa: user.idEmpresa }, include: { permissoes: { include: { permissao: true } } }, orderBy: { nome: 'asc' } });
  }
  criarDepartamento(user: UserContext, dto: DepartamentoDto) {
    return this.prisma.departamento.create({ data: { idEmpresa: user.idEmpresa, ...dto } });
  }
  usuarios(user: UserContext) {
    return this.prisma.usuario.findMany({ where: { idEmpresa: user.idEmpresa }, select: usuarioPublico, orderBy: { username: 'asc' } });
  }
  private async bloquearEmpresa(tx: Prisma.TransactionClient, idEmpresa: number) {
    await tx.$queryRaw`SELECT "id" FROM "Empresa" WHERE "id" = ${idEmpresa} FOR NO KEY UPDATE`;
  }

  /**
   * Garante que todas as permissões do catálogo existam na tabela Permissao.
   * Roda FORA da transação, em uma única query (createMany + skipDuplicates),
   * porque Permissao é uma tabela global (não depende da empresa) e a operação é idempotente.
   * Assim a transação não gasta tempo (nem round-trips) fazendo upsert um a um.
   */
  private garantirCatalogo(): Promise<void> {
    this.catalogoGarantido ??= this.prisma.permissao
      .createMany({ data: PERMISSOES.map(nome => ({ nome })), skipDuplicates: true })
      .then(() => undefined)
      .catch(err => {
        // Se falhar, limpa o cache para a próxima requisição tentar de novo.
        this.catalogoGarantido = undefined;
        throw err;
      });
    return this.catalogoGarantido;
  }

  private async permissoes(tx: Prisma.TransactionClient, nomes: string[]) {
    if (new Set(nomes).size !== nomes.length || nomes.some(n => !PERMISSOES.includes(n))) {
      throw new BadRequestException('Permissão desconhecida ou repetida.');
    }
    // Uma única query dentro da transação (antes eram N upserts).
    // Como o catálogo já foi garantido antes da transação, todas devem existir.
    const lista = await tx.permissao.findMany({
      where: { nome: { in: nomes } },
      select: { id: true, nome: true },
    });
    if (lista.length !== nomes.length) {
      throw new BadRequestException('Permissão desconhecida ou repetida.');
    }
    return lista;
  }
  private async autorizarConcessao(tx: Prisma.TransactionClient, user: UserContext, nomes: string[]) {
    // Releitura sob o lock da empresa: não confia nas permissões/departamento
    // que estavam no contexto quando a requisição entrou no guard.
    const gestor = await tx.usuario.findFirst({
      where: { id: user.id, idEmpresa: user.idEmpresa, ativo: true },
      include: { permissoes: { include: { permissao: true } }, departamento: { include: { permissoes: { include: { permissao: true } } } } },
    });
    const setor = new Set(gestor?.departamento?.permissoes.map(p => p.permissao.nome) ?? []);
    const efetivas = new Set(gestor?.permissoes.filter(p => setor.has(p.permissao.nome)).map(p => p.permissao.nome) ?? []);
    if (!efetivas.has('acessos.gerenciar') || nomes.some(nome => !efetivas.has(nome))) {
      throw new ForbiddenException('O gestor só pode conceder permissões que possui efetivamente. Solicite a outro gestor autorizado.');
    }
    return gestor!;
  }
  async definirDepartamento(user: UserContext, id: number, nomes: string[]) {
    await this.garantirCatalogo(); // fora da transação
    return this.prisma.$transaction(async tx => {
      await this.bloquearEmpresa(tx, user.idEmpresa);
      const departamento = await tx.departamento.findFirst({ where: { id, idEmpresa: user.idEmpresa } });
      if (!departamento) throw new NotFoundException('Departamento não encontrado.');
      const gestor = await this.autorizarConcessao(tx, user, nomes);
      if (id === gestor.departamentoId) throw new ForbiddenException('As permissões do seu departamento devem ser alteradas por outro gestor autorizado, de outro departamento.');
      const permissoes = await this.permissoes(tx, nomes);
      await tx.departamentoPermissao.deleteMany({ where: { departamentoId: id, idEmpresa: user.idEmpresa } });
      await tx.departamentoPermissao.createMany({ data: permissoes.map(p => ({ idEmpresa: user.idEmpresa, departamentoId: id, permissaoId: p.id })) });
      return { departamentoId: id, permissoes: nomes };
    }, TX_OPTIONS);
  }
  private async validarDepartamento(tx: Prisma.TransactionClient, idEmpresa: number, id: number, nomes?: string[]) {
    const departamento = await tx.departamento.findFirst({ where: { id, idEmpresa }, include: { permissoes: { include: { permissao: true } } } });
    if (!departamento) throw new BadRequestException('Departamento inválido para esta empresa.');
    const permitidas = new Set(departamento.permissoes.map(p => p.permissao.nome));
    if (nomes?.some(n => !permitidas.has(n))) throw new BadRequestException('Permissões do usuário devem estar autorizadas no departamento.');
  }
  async criarUsuario(user: UserContext, dto: UsuarioDto) {
    if (!!dto.pessoaId === !!dto.pessoa) throw new BadRequestException('Informe pessoaId ou os dados de pessoa, apenas um deles.');
    // Trabalho pesado (hash) e sincronização do catálogo ficam fora da transação.
    const [password] = await Promise.all([hashSenha(dto.senha), this.garantirCatalogo()]);
    return this.prisma.$transaction(async tx => {
      await this.bloquearEmpresa(tx, user.idEmpresa);
      await this.autorizarConcessao(tx, user, dto.permissoes);
      await this.validarDepartamento(tx, user.idEmpresa, dto.departamentoId, dto.permissoes);
      const permissoes = await this.permissoes(tx, dto.permissoes);
      const pessoa = dto.pessoaId
        ? await tx.pessoa.findFirst({ where: { id: dto.pessoaId, idEmpresa: user.idEmpresa } })
        : await tx.pessoa.create({ data: { ...dto.pessoa!, idEmpresa: user.idEmpresa } });
      if (!pessoa) throw new BadRequestException('Pessoa inválida para esta empresa.');
      const usuario = await tx.usuario.create({ data: { idEmpresa: user.idEmpresa, pessoaId: pessoa.id, departamentoId: dto.departamentoId, username: dto.username, password }, select: { id: true } });
      await tx.usuarioPermissao.createMany({ data: permissoes.map(p => ({ idEmpresa: user.idEmpresa, usuarioId: usuario.id, permissaoId: p.id })) });
      return tx.usuario.findFirstOrThrow({ where: { id: usuario.id, idEmpresa: user.idEmpresa }, select: usuarioPublico });
    }, TX_OPTIONS);
  }
  async definirUsuario(user: UserContext, id: number, nomes: string[]) {
    if (id === user.id) throw new ForbiddenException('Suas permissões devem ser alteradas por outro gestor autorizado.');
    await this.garantirCatalogo(); // fora da transação
    return this.prisma.$transaction(async tx => {
      await this.bloquearEmpresa(tx, user.idEmpresa);
      const usuario = await tx.usuario.findFirst({ where: { id, idEmpresa: user.idEmpresa } });
      if (!usuario) throw new NotFoundException('Usuário não encontrado.');
      await this.autorizarConcessao(tx, user, nomes);
      if (!usuario.departamentoId) throw new BadRequestException('Vincule o usuário a um departamento.');
      await this.validarDepartamento(tx, user.idEmpresa, usuario.departamentoId, nomes);
      const permissoes = await this.permissoes(tx, nomes);
      await tx.usuarioPermissao.deleteMany({ where: { usuarioId: id, idEmpresa: user.idEmpresa } });
      await tx.usuarioPermissao.createMany({ data: permissoes.map(p => ({ idEmpresa: user.idEmpresa, usuarioId: id, permissaoId: p.id })) });
      return { usuarioId: id, permissoes: nomes };
    }, TX_OPTIONS);
  }
  async atualizarUsuario(user: UserContext, id: number, dto: AtualizarUsuarioDto) {
    if (id === user.id) throw new BadRequestException('Use outro gestor para alterar seu departamento ou ativação.');
    return this.prisma.$transaction(async tx => {
      await this.bloquearEmpresa(tx, user.idEmpresa);
      const usuario = await tx.usuario.findFirst({ where: { id, idEmpresa: user.idEmpresa } });
      if (!usuario) throw new NotFoundException('Usuário não encontrado.');
      if (dto.departamentoId) await this.validarDepartamento(tx, user.idEmpresa, dto.departamentoId);
      const atualizado = await tx.usuario.update({ where: { id, idEmpresa: user.idEmpresa }, data: dto, select: usuarioPublico });
      if (dto.departamentoId && dto.departamentoId !== usuario.departamentoId) {
        // Não transporta permissões de um setor para outro.
        await tx.usuarioPermissao.deleteMany({ where: { usuarioId: id, idEmpresa: user.idEmpresa } });
        atualizado.permissoes = [];
      }
      await tx.sessaoRefresh.updateMany({ where: { usuarioId: id, idEmpresa: user.idEmpresa, revogadoEm: null }, data: { revogadoEm: new Date() } });
      return atualizado;
    }, TX_OPTIONS);
  }
}