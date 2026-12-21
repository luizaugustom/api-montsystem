import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { SettingsUnlockGuard } from './settings-unlock.guard';
import { PermissionsGuard } from '../../shared/guards/permissions.guard';
import { User } from '../users/entities/user.entity';
import { UserPermission } from '../users/entities/user-permission.entity';
import { UsersModule } from '../users/users.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([User, UserPermission]),
    forwardRef(() => UsersModule),
  ],
  controllers: [AuthController],
  providers: [AuthService, AuthGuard, SettingsUnlockGuard, PermissionsGuard],
  exports: [AuthService, AuthGuard, SettingsUnlockGuard, PermissionsGuard, UsersModule],
})
export class AuthModule {}
