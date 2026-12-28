import "server-only";
import twilio from "twilio";

export class SmsUnavailableError extends Error {
  constructor() {
    super("SMS delivery unavailable");
    this.name = "SmsUnavailableError";
  }
}

export function smsDelivery(): (phone: string, code: string) => Promise<void> {
  const { SMS_PROVIDER, TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM } = process.env;
  // Validate synchronously so callers can fail before changing an OTP challenge.
  if (
    SMS_PROVIDER !== "twilio" ||
    !TWILIO_ACCOUNT_SID || !/^AC[0-9a-fA-F]{32}$(?![\s\S])/.test(TWILIO_ACCOUNT_SID) ||
    !TWILIO_AUTH_TOKEN?.trim() ||
    !TWILIO_FROM || !/^\+[1-9][0-9]{1,14}$(?![\s\S])/.test(TWILIO_FROM)
  ) throw new SmsUnavailableError();

  try {
    const client = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, {
      timeout: 5000,
      autoRetry: false,
      logLevel: "silent",
    });
    return async (phone, code) => {
      try {
        const message = await client.messages.create({
          to: phone,
          from: TWILIO_FROM,
          body: `Votre code Ndolo : ${code}. Valable 10 minutes.`,
        });
        // Provider acceptance is not proof of handset delivery.
        if (
          !/^SM[0-9a-fA-F]{32}$(?![\s\S])/.test(message.sid) ||
          !["accepted", "queued", "sending", "sent", "delivered"].includes(message.status)
        ) throw new SmsUnavailableError();
      } catch {
        throw new SmsUnavailableError();
      }
    };
  } catch {
    throw new SmsUnavailableError();
  }
}
