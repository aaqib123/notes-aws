
import { Module } from '@nestjs/common';
import { MeController } from './me.controller.ts';
import { UsersRepository } from './users.repository.ts';

@Module({
  controllers: [MeController],
  providers: [UsersRepository],
  exports: [UsersRepository],
})
export class UsersModule {}
