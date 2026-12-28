import { voiceMethod } from "@/lib/twilio-webhook";
import { localPanelRequest } from "@/lib/local-panel-request";
import twilioClient from "@/lib/twilio";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!localPanelRequest(req)) return new Response(null, { status: 403 });
  if (!twilioClient) {
    return Response.json(
      { error: "Twilio client not initialized" },
      { status: 500 }
    );
  }

  const incomingPhoneNumbers = await twilioClient.incomingPhoneNumbers.list({
    limit: 20,
  });
  return Response.json(incomingPhoneNumbers);
}

export async function POST(req: Request) {
  if (!localPanelRequest(req)) return new Response(null, { status: 403 });
  if (!twilioClient) {
    return Response.json(
      { error: "Twilio client not initialized" },
      { status: 500 }
    );
  }

  const { phoneNumberSid, voiceUrl } = await req.json();
  const incomingPhoneNumber = await twilioClient
    .incomingPhoneNumbers(phoneNumberSid)
    .update({ voiceUrl, voiceMethod });

  return Response.json(incomingPhoneNumber);
}
