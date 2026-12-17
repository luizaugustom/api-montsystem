import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { IntegrationsController } from './integrations.controller';
import { IntegrationsService } from './integrations.service';
import { IntegrationsStorage } from './integrations-storage';
import { IntegrationSettings } from './entities/integration-settings.entity';
import { AuthModule } from '../auth/auth.module';
import { InterPixService } from '../../shared/services/inter-pix.service';
import { InterBoletoService } from '../../shared/services/inter-boleto.service';

@Module({
  imports: [TypeOrmModule.forFeature([IntegrationSettings]), AuthModule],
  controllers: [IntegrationsController],
  providers: [IntegrationsStorage, IntegrationsService, InterPixService, InterBoletoService],
  exports: [IntegrationsStorage, IntegrationsService, InterPixService, InterBoletoService],
})
export class IntegrationsModule {}
