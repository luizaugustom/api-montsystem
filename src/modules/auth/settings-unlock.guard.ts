import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { AuthService } from './auth.service';

@Injectable()
export class SettingsUnlockGuard implements CanActivate {
  constructor(private readonly auth: AuthService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const token = req.headers['x-settings-token'] as string | undefined;
    if (!token) {
      throw new ForbiddenException('Confirme a verificação em duas etapas para acessar as configurações.');
    }

    let payload;
    try {
      payload = this.auth.verifySettingsToken(token);
    } catch {
      throw new ForbiddenException('Confirme a verificação em duas etapas para acessar as configurações.');
    }

    if (!req.user || payload.sub !== req.user.id) {
      throw new ForbiddenException('Confirme a verificação em duas etapas para acessar as configurações.');
    }
    return true;
  }
}
