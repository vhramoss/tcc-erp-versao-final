# ERP PME: web ERP for small businesses

![ERP PME](docs/images/capa.png)

**Live app:** https://tcc-erp-final.vercel.app/ (login required)

Multi-tenant ERP built as a Computer Engineering final project (ESAMC Campinas, 2026) by **Victor Hugo Ramos** and **Mateus Pelegrim da Silva**, advised by Prof. Diego Aparecido Dascenzio. The interface is in Portuguese.

## Features
Dashboard, orders, customers, products, inventory, purchases, finance and access control.

## Screenshots
**Dashboard**
![Dashboard](docs/images/painel.png)

**Finance**
![Finance](docs/images/financeiro.png)

**Login**
![Login](docs/images/login.png)

## Stack
- **Backend:** NestJS, Prisma, PostgreSQL
- **Frontend:** Next.js 15, React 19, TypeScript, Tailwind CSS, TanStack Query
- **Hosting:** Vercel (frontend), Render (API), KingHost (database)

## Architecture
```mermaid
flowchart LR
    U([Browser]) -->|HTTPS + httpOnly cookies| B
    subgraph Vercel
        B["Next.js 15<br/>UI + BFF (CSRF)"]
    end
    subgraph Render
        A["NestJS API<br/>JWT + permissions"]
        P[Prisma]
        A --> P
    end
    subgraph KingHost
        D[(PostgreSQL)]
    end
    B -->|REST + JWT| A
    P -->|SQL transactions| D
```

- **Atomic orders:** order, items, stock movements and receivable are written in one transaction.
- **Tenant isolation:** composite foreign keys include the company ID.
- **Sessions:** httpOnly cookies, CSRF protection, rotating refresh tokens.
- **Authorization:** permissions per user and department.

## Running locally
You need Node.js and an empty PostgreSQL database.

```bash
# API (http://localhost:3000)
cp .env.example .env      # set DATABASE_URL, both JWT secrets and SEED_ADMIN_PASSWORD
npm install
npm run prisma:deploy
npm run seed:dev          # creates a demo company and the user "dev"
npm run start:dev

# Frontend (http://localhost:3001), in another terminal
cd frontend
cp .env.example .env.local
npm install
npm run dev
```

## Tests
`npm test` (API) and, inside `frontend/`, `npm test`. Some tests may need a configured database.

## Documentation
Detailed notes (in Portuguese) are in [`docs/`](docs/).
