import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Boleto } from './entities/boleto.entity';
import { BoletosRepository } from './boletos.repository';
import { BoletosService } from './boletos.service';
import { BoletosController } from './boletos.controller';
import { BoletoListener } from './listeners/boleto.listener';
import { IntegrationsModule } from '../integrations/integrations.module';
import { AuthModule } from '../auth/auth.module';
import { CustomersModule } from '../customers/customers.module';
import { EmailService } from '../../shared/services/email.service';
import { ResendService } from '../../shared/services/resend.service';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { MonthlyCharge } from '../monthly-charges/entities/monthly-charge.entity';
import { MonthlyChargesModule } from '../monthly-charges/monthly-charges.module';
import { NFeModule } from '../nfe/nfe.module';
import { BillingNotificationsModule } from '../billing-notifications/billing-notifications.module';
import { SalesModule } from '../sales/sales.module';
import { SpacesModule } from '../../shared/storage/spaces.module';
import { BoletosCron } from './boletos.cron';

@Module({
  imports: [
    TypeOrmModule.forFeature([Boleto, MonthlyCharge]),
    IntegrationsModule,
    AuthModule,
    CustomersModule,
    WhatsappModule,
    NFeModule,
    BillingNotificationsModule,
    SpacesModule,
    forwardRef(() => MonthlyChargesModule),
    // forwardRef: BoletosService injeta SalesRepository (issue({ saleId })).
    // SalesController injeta BoletosService (POST /sales/:id/issue-boleto).
    // Não registrar Sale aqui — já vem via SalesModule.
    forwardRef(() => SalesModule),
  ],
  providers: [
    BoletosRepository,
    BoletosService,
    ResendService,
    EmailService,
    BoletoListener,
    BoletosCron,
  ],
  controllers: [BoletosController],
  exports: [BoletosService, BoletosRepository, TypeOrmModule],
})
export class BoletosModule {}
