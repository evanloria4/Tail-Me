import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';

// Runtime queries go through Supabase's transaction pooler (DATABASE_URL, port 6543)
// Timeouts so a dead connection fails instead of hanging its caller forever
const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 15_000,
  query_timeout: 60_000,
});

const prisma = new PrismaClient({ adapter });

export default prisma;
