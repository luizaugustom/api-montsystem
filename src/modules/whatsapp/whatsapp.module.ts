import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { WhatsappMessage } from './entities/whatsapp-message.entity';
import { WhatsappRepository } from './whatsapp.repository';
import { WhatsappService } from './whatsapp.service';
import { WhatsappController } from './whatsapp.controller';
import { MetaWhatsappService } from '../../shared/services/meta-whatsapp.service';
import { IntegrationsModule } from '../integrations/integrations.module';
import { AuthModule } from '../auth/auth.module';
import { AntiBanService } from './anti-ban.service';
import { BulkDispatchService } from './bulk-dispatch.service';
import { BulkDispatchCron } from './bulk-dispatch.cron';
import { ContactsModule } from '../contacts/contacts.module';
import { CustomersModule } from '../customers/customers.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([WhatsappMessage]),
    IntegrationsModule,
    AuthModule,
    ContactsModule,
    forwardRef(() => CustomersModule),
  ],
  providers: [
    WhatsappRepository,
    WhatsappService,
    MetaWhatsappService,
    AntiBanService,
    BulkDispatchService,
    BulkDispatchCron,
  ],
  controllers: [WhatsappController],
  exports: [WhatsappService, MetaWhatsappService, TypeOrmModule],
})
export class WhatsappModule {}
