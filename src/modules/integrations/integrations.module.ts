import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { IntegrationsController } from './integrations.controller';
import { IntegrationsService } from './integrations.service';
import { IntegrationsStorage } from './integrations-storage';
import { IntegrationSettings } from './entities/integration-settings.entity';
import { AuthModule } from '../auth/auth.module';
import { InterPixService } from '../../shared/services/inter-pix.service';

@Module({
  imports: [TypeOrmModule.forFeature([IntegrationSettings]), AuthModule],
  controllers: [IntegrationsController],
  providers: [IntegrationsStorage, IntegrationsService, InterPixService],
  exports: [IntegrationsStorage, IntegrationsService, InterPixService],
})
export class IntegrationsModule {}
