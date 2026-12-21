import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { z } from 'zod';
import { AuthService } from './auth.service';
import { AuthGuard } from './auth.guard';
import { CurrentUser } from './user.decorator';
import { UsersService } from '../users/users.service';
import { UsersRepository } from '../users/users.repository';

const LoginSchema = z.object({ username: z.string(), password: z.string() });
const ChallengeSchema = z.object({
  token: z.string().min(10),
  code: z.string().min(6).max(20),
});
const SetupStartSchema = z.object({ token: z.string().min(10) });
const StepUpSchema = z.object({ code: z.string().min(6).max(20) });

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly users: UsersService,
    private readonly usersRepo: UsersRepository,
  ) {}

  @Post('login')
  @UseGuards(ThrottlerGuard)
  async login(@Body() body: any) {
    const parsed = LoginSchema.parse(body);
    return this.authService.login(parsed.username, parsed.password);
  }

  @Post('2fa/setup')
  @UseGuards(ThrottlerGuard)
  async startSetup(@Body() body: any) {
    const parsed = SetupStartSchema.parse(body);
    return this.authService.startTwoFactorSetup(parsed.token);
  }

  @Post('2fa/setup/confirm')
  @UseGuards(ThrottlerGuard)
  async confirmSetup(@Body() body: any) {
    const parsed = ChallengeSchema.parse(body);
    return this.authService.confirmTwoFactorSetup(parsed.token, parsed.code);
  }

  @Post('2fa/verify')
  @UseGuards(ThrottlerGuard)
  async verify(@Body() body: any) {
    const parsed = ChallengeSchema.parse(body);
    return this.authService.verifyTwoFactorLogin(parsed.token, parsed.code);
  }

  /** Segunda confirmação para abrir Configurações. */
  @Post('2fa/step-up')
  @UseGuards(AuthGuard, ThrottlerGuard)
  async stepUp(@CurrentUser() user: { id: string }, @Body() body: any) {
    const parsed = StepUpSchema.parse(body);
    return this.authService.confirmSettingsAccess(user.id, parsed.code);
  }

  /**
   * Perfil mínimo do usuário autenticado: id, username, name, email, role.
   */
  @Get('me')
  @UseGuards(AuthGuard)
  async me(@CurrentUser() user: { id: string }) {
    return this.users.getPublicProfile(user.id);
  }

  /**
   * Matriz de permissões do próprio usuário autenticado. Usado pelo frontend
   * para gate de UI. O backend (PermissionsGuard) é a fronteira real — esta
   * informação é redundante com o que o guard checa a cada request.
   */
  @Get('permissions')
  @UseGuards(AuthGuard)
  async myPermissions(@CurrentUser() user: { id: string; role: string }) {
    if (user.role === 'admin') {
      return { isAdmin: true, permissions: [] as { resource: string; level: string }[] };
    }
    const perms = await this.usersRepo.findPermissionsForUser(user.id);
    return {
      isAdmin: false,
      permissions: perms.map((p) => ({ resource: p.resource, level: p.level })),
    };
  }
}
