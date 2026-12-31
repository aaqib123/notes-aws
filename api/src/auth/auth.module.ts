
import { Module } from '@nestjs/common';
import { UsersModule } from '../users/users.module.ts';
import { AuthController } from './auth.controller.ts';
import { CredentialsService } from './credentials.service.ts';
import { DrizzleRefreshTokenStore } from './drizzle-refresh-token.store.ts';
import { JwtAuth } from './jwt-auth.provider.ts';

@Module({
  imports: [UsersModule],
  controllers: [AuthController],
  providers: [JwtAuth, CredentialsService, DrizzleRefreshTokenStore],
})
export class AuthModule {}
