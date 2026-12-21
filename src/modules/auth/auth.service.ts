import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Inject, forwardRef } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import * as bcrypt from 'bcrypt';
import * as QRCode from 'qrcode';
import { UsersRepository } from '../users/users.repository';
import { User } from '../users/entities/user.entity';
import { openSecret, sealSecret } from '../../shared/utils/secret-box';
import {
  buildOtpAuthUrl,
  generateBackupCodes,
  generateTotpSecret,
  normalizeBackupCode,
  verifyTotpCode,
} from '../../shared/utils/totp';

if (!process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET não configurado. Defina a env antes de iniciar a API.');
}
const SECRET = process.env.JWT_SECRET;
const EXPIRES_IN = '1h';
const CHALLENGE_EXPIRES_IN = '10m';

export interface JwtPayload {
  sub: string;
  username: string;
  tokenVersion: number;
  purpose?: '2fa-login' | '2fa-setup' | 'settings';
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(forwardRef(() => UsersRepository))
    private readonly users: UsersRepository,
  ) {}

  async login(username: string, password: string) {
    const user = await this.users.findByUsername(username);
    if (!user) throw new UnauthorizedException('Credenciais inválidas');
    if (!user.active) throw new UnauthorizedException('Usuário desativado');

    const ok = await bcrypt.compare(password, user.passwordHash);
    if (!ok) throw new UnauthorizedException('Credenciais inválidas');

    if (user.twoFactorEnabled && user.twoFactorSecret) {
      return {
        requiresTwoFactor: true as const,
        challengeToken: this.signChallenge(user, '2fa-login'),
      };
    }

    return {
      requiresTwoFactorSetup: true as const,
      setupToken: this.signChallenge(user, '2fa-setup'),
    };
  }

  async startTwoFactorSetup(setupToken: string) {
    const user = await this.userFromChallenge(setupToken, '2fa-setup');
    if (user.twoFactorEnabled) {
      throw new BadRequestException('A verificação em duas etapas já está ativa.');
    }

    let secret = user.twoFactorPendingSecret ? openSecret(user.twoFactorPendingSecret) : '';
    if (!secret) {
      secret = generateTotpSecret();
      await this.users.save({ id: user.id, twoFactorPendingSecret: sealSecret(secret) });
    }

    const otpauthUrl = buildOtpAuthUrl(secret, user.username);
    const qrDataUrl = await QRCode.toDataURL(otpauthUrl, { margin: 1, width: 220 });
    return { secret, otpauthUrl, qrDataUrl };
  }

  async confirmTwoFactorSetup(setupToken: string, code: string) {
    const user = await this.userFromChallenge(setupToken, '2fa-setup');
    if (!user.twoFactorPendingSecret) {
      throw new BadRequestException('Inicie a configuração da verificação em duas etapas.');
    }
    const secret = openSecret(user.twoFactorPendingSecret);
    if (!verifyTotpCode(secret, code)) {
      throw new UnauthorizedException('Código inválido');
    }

    const backupCodes = generateBackupCodes();
    const hashes = await Promise.all(backupCodes.map((item) => bcrypt.hash(normalizeBackupCode(item), 10)));
    await this.users.save({
      id: user.id,
      twoFactorEnabled: true,
      twoFactorSecret: sealSecret(secret),
      twoFactorPendingSecret: null,
      twoFactorBackupHashes: JSON.stringify(hashes),
    });

    const fresh = (await this.users.findById(user.id))!;
    return {
      ...this.issueSession(fresh),
      backupCodes,
    };
  }

  async verifyTwoFactorLogin(challengeToken: string, code: string) {
    const user = await this.userFromChallenge(challengeToken, '2fa-login');
    const ok = await this.consumeTwoFactorCode(user, code);
    if (!ok) throw new UnauthorizedException('Código inválido');
    const fresh = (await this.users.findById(user.id))!;
    return this.issueSession(fresh);
  }

  /** Confere TOTP ou código de recuperação do usuário autenticado. */
  async assertTwoFactorCode(userId: string, code: string) {
    const user = await this.users.findById(userId);
    if (!user) throw new UnauthorizedException('Usuário não encontrado');
    if (!user.twoFactorEnabled || !user.twoFactorSecret) {
      throw new BadRequestException('Ative a verificação em duas etapas para continuar.');
    }
    const ok = await this.consumeTwoFactorCode(user, code);
    if (!ok) throw new UnauthorizedException('Código de verificação inválido');
  }

  async confirmSettingsAccess(userId: string, code: string) {
    await this.assertTwoFactorCode(userId, code);
    const user = await this.users.findById(userId);
    if (!user) throw new UnauthorizedException('Usuário não encontrado');
    const settingsToken = jwt.sign(
      { sub: user.id, username: user.username, tokenVersion: user.tokenVersion, purpose: 'settings' },
      SECRET,
      { expiresIn: '30m' },
    );
    return { settingsToken, expiresIn: 1800 };
  }

  verifySettingsToken(token: string): JwtPayload {
    try {
      const payload = jwt.verify(token, SECRET) as JwtPayload;
      if (payload.purpose !== 'settings') throw new Error('purpose');
      return payload;
    } catch {
      throw new UnauthorizedException('Confirme a verificação em duas etapas para acessar as configurações.');
    }
  }

  verifyToken(token: string): JwtPayload {
    try {
      const payload = jwt.verify(token, SECRET) as JwtPayload;
      if (payload.purpose) throw new Error('challenge');
      return payload;
    } catch (e) {
      throw new UnauthorizedException('Token inválido');
    }
  }

  sign(payload: JwtPayload): string {
    return jwt.sign(payload, SECRET, { expiresIn: EXPIRES_IN });
  }

  toPublic(user: User) {
    return {
      id: user.id,
      username: user.username,
      name: user.name,
      email: user.email ?? null,
      role: user.role,
      twoFactorEnabled: !!user.twoFactorEnabled,
    };
  }

  private issueSession(user: User) {
    return {
      token: this.sign({ sub: user.id, username: user.username, tokenVersion: user.tokenVersion }),
      user: this.toPublic(user),
    };
  }

  private signChallenge(user: User, purpose: '2fa-login' | '2fa-setup') {
    return jwt.sign(
      { sub: user.id, username: user.username, tokenVersion: user.tokenVersion, purpose },
      SECRET,
      { expiresIn: CHALLENGE_EXPIRES_IN },
    );
  }

  private async userFromChallenge(token: string, purpose: '2fa-login' | '2fa-setup') {
    let payload: JwtPayload;
    try {
      payload = jwt.verify(token, SECRET) as JwtPayload;
    } catch {
      throw new UnauthorizedException('Sessão de verificação expirada. Entre novamente.');
    }
    if (payload.purpose !== purpose) {
      throw new UnauthorizedException('Sessão de verificação inválida. Entre novamente.');
    }
    const user = await this.users.findById(payload.sub);
    if (!user || !user.active) throw new UnauthorizedException('Usuário inválido');
    if (user.tokenVersion !== payload.tokenVersion) {
      throw new UnauthorizedException('Sessão invalidada. Entre novamente.');
    }
    return user;
  }

  private async consumeTwoFactorCode(user: User, code: string): Promise<boolean> {
    const raw = String(code || '').trim();
    if (!raw) return false;

    if (user.twoFactorSecret && verifyTotpCode(openSecret(user.twoFactorSecret), raw)) {
      return true;
    }

    const normalized = normalizeBackupCode(raw);
    if (normalized.length < 8 || !user.twoFactorBackupHashes) return false;

    let hashes: string[] = [];
    try {
      hashes = JSON.parse(user.twoFactorBackupHashes);
    } catch {
      return false;
    }

    for (let i = 0; i < hashes.length; i++) {
      if (await bcrypt.compare(normalized, hashes[i])) {
        hashes.splice(i, 1);
        await this.users.save({ id: user.id, twoFactorBackupHashes: JSON.stringify(hashes) });
        return true;
      }
    }
    return false;
  }
}
