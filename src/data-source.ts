import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { DataSource } from 'typeorm';
import { buildPostgresOptions } from './shared/database/postgres-options';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const dotenv = require('dotenv');
const cwd = process.cwd();
const envFile = fs.existsSync(path.join(cwd, '.env'))
  ? path.join(cwd, '.env')
  : fs.existsSync(path.join(cwd, '.env.example'))
    ? path.join(cwd, '.env.example')
    : null;
if (envFile) {
  dotenv.config({ path: envFile });
}

export default new DataSource(
  buildPostgresOptions({
    entities: [path.join(__dirname, '**', '*.entity{.ts,.js}')],
    migrations: [path.join(__dirname, 'migrations', '*{.ts,.js}')],
  }),
);
