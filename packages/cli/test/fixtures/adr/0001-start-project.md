# 0001 Only the repository layer reaches the database
- Durum: accepted
- Kapsam: `src/db/**`, `src/**/repo.ts`

## Karar
Queries go through src/db.
