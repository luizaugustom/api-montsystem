import { Body, Controller, Delete, Get, Param, Post, Put, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AuthGuard } from '../auth/auth.guard';
import { SettingsUnlockGuard } from '../auth/settings-unlock.guard';
import { AuthService } from '../auth/auth.service';
import { CurrentUser } from '../auth/user.decorator';
import { PermissionsGuard } from '../../shared/guards/permissions.guard';
import { Permissions } from '../../shared/decorators/permissions.decorator';
import { UsersService } from './users.service';
import { LEVELS, RESOURCES } from '../../shared/permissions/resources';

const PermissionSchema = z.object({
  resource: z.enum(RESOURCES),
  level: z.enum(LEVELS),
});

const CreateUserSchema = z.object({
  username: z.string().min(3, 'Username deve ter ao menos 3 caracteres').max(64),
  password: z.string().min(6, 'Senha deve ter ao menos 6 caracteres'),
  name: z.string().min(1, 'Nome obrigatório'),
  email: z.string().email('Email inválido').optional(),
  role: z.enum(['admin', 'user']).optional(),
  active: z.boolean().optional(),
  permissions: z.array(PermissionSchema).optional(),
  totpCode: z.string().min(6, 'Informe o código de verificação').max(20),
});

const UpdateUserSchema = z.object({
  name: z.string().min(1).optional(),
  email: z.string().email().nullable().optional(),
  password: z.string().min(6).optional(),
  role: z.enum(['admin', 'user']).optional(),
  active: z.boolean().optional(),
  permissions: z.array(PermissionSchema).optional(),
  totpCode: z.string().min(6, 'Informe o código de verificação').max(20),
});

const DeleteUserSchema = z.object({
  totpCode: z.string().min(6, 'Informe o código de verificação').max(20),
});

@Controller('users')
@UseGuards(AuthGuard, PermissionsGuard, SettingsUnlockGuard)
@Permissions('users', 'edit')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly auth: AuthService,
  ) {}

  @Get()
  async list() {
    const all = await this.users.list();
    return all.map((user) => this.users.toSafeUser(user));
  }

  @Get(':id')
  async findOne(@Param('id') id: string) {
    const u = await this.users.getById(id);
    return { ...this.users.toSafeUser(u), permissions: u.permissions ?? [] };
  }

  @Post()
  async create(@CurrentUser() actor: { id: string }, @Body() body: any) {
    const parsed = CreateUserSchema.parse(body);
    await this.auth.assertTwoFactorCode(actor.id, parsed.totpCode);
    const { totpCode: _totp, ...input } = parsed;
    const created = await this.users.create(input);
    return this.users.toSafeUser(created);
  }

  @Put(':id')
  async update(@CurrentUser() actor: { id: string }, @Param('id') id: string, @Body() body: any) {
    const parsed = UpdateUserSchema.parse(body);
    await this.auth.assertTwoFactorCode(actor.id, parsed.totpCode);
    const { totpCode: _totp, ...input } = parsed;
    const updated = await this.users.update(id, input as any);
    return this.users.toSafeUser(updated);
  }

  @Delete(':id')
  async remove(@CurrentUser() actor: { id: string }, @Param('id') id: string, @Body() body: any) {
    const parsed = DeleteUserSchema.parse(body ?? {});
    await this.auth.assertTwoFactorCode(actor.id, parsed.totpCode);
    await this.users.remove(id);
    return { ok: true };
  }
}
