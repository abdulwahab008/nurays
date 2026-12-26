import Redis from 'ioredis';
import nodemailer from 'nodemailer';
import { Queue } from 'bullmq';
import { redisUrl } from '../src/config/redis';
import { emailProvider } from '../src/config/env';
import { defineJob, enqueue } from '../src/jobs/queue';
import emailService from '../src/services/email.service';

jest.mock('ioredis');
jest.mock('bullmq');
jest.mock('nodemailer');

// What a developer's backend/.env holds: Prisma's client copies it into process.env when it loads.
const devEnv = {
  REDIS_URL: 'redis://dev-redis.invalid:6379',
  EMAIL_SERVICE: 'gmail',
  EMAIL_USER: 'dev@example.invalid',
  EMAIL_PASSWORD: 'app-password',
  SMTP_HOST: 'smtp.example.invalid',
};
Object.assign(process.env, devEnv);

it('a test run ignores the dev Redis and mail login: jobs run in this process and no mail transport is built', async () => {
  const ran = jest.fn();
  defineJob('isolation.probe', async () => ran());
  await enqueue('isolation.probe', {});
  await emailService.sendEmail({ to: 'someone@t.test', subject: 'probe', html: 'probe' });

  expect(ran).toHaveBeenCalled();
  expect(Redis).not.toHaveBeenCalled();
  expect(Queue).not.toHaveBeenCalled();
  expect(nodemailer.createTransport).not.toHaveBeenCalled();
});

it('TEST_USE_REAL_SERVICES=true opts a test run back in', () => {
  process.env.TEST_USE_REAL_SERVICES = 'true';
  expect(redisUrl()).toBe(devEnv.REDIS_URL);
  expect(emailProvider()).toBe('gmail');
});
