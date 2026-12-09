import { config } from "../config.ts";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send(msg: MailMessage): Promise<void>;
}

export class MemoryMailer implements Mailer {
  readonly outbox: (MailMessage & { from: string })[] = [];

  async send(msg: MailMessage): Promise<void> {
    this.outbox.push({ ...msg, from: config.mailFrom });
  }
}
