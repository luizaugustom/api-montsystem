import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ExpenseCategoriesRepository } from './expense-categories.repository';

const DEFAULT_CATEGORIES: Array<{ name: string; color: string }> = [
  { name: 'Impostos', color: '#b45309' },
  { name: 'Alimentação', color: '#16a34a' },
  { name: 'Combustível', color: '#2563eb' },
  { name: 'Investimentos', color: '#7c3aed' },
];

function normalizeName(name: string) {
  return name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .trim()
    .toLowerCase();
}

/** Garante as categorias pedidas para o cadastro de despesas. Idempotente. */
@Injectable()
export class ExpenseCategoriesSeeder implements OnModuleInit {
  private readonly logger = new Logger(ExpenseCategoriesSeeder.name);

  constructor(private repo: ExpenseCategoriesRepository) {}

  async onModuleInit() {
    const existing = await this.repo.findAll();
    const byName = new Map(existing.map((cat) => [normalizeName(cat.name), cat]));
    let created = 0;

    for (const item of DEFAULT_CATEGORIES) {
      const current = byName.get(normalizeName(item.name));
      if (!current) {
        await this.repo.create({ name: item.name, color: item.color, active: true });
        created += 1;
        continue;
      }
      if (!current.active) {
        await this.repo.update(current.id, { active: true });
      }
    }

    if (created > 0) {
      this.logger.log(`Categorias de despesa criadas: ${created}.`);
    }
  }
}
