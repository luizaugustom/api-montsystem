import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CustomersController } from './customers.controller';
import { Customer } from './entities/customer.entity';
import { CustomersRepository } from './customers.repository';
import { CustomersService } from './customers.service';
import { CustomerWelcomeListener } from './listeners/customer-welcome.listener';
import { AuthModule } from '../auth/auth.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Customer]),
    AuthModule,
    forwardRef(() => WhatsappModule),
  ],
  controllers: [CustomersController],
  providers: [CustomersRepository, CustomersService, CustomerWelcomeListener],
  exports: [CustomersService, CustomersRepository],
})
export class CustomersModule {}
