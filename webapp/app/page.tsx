import CallInterface from "@/components/call-interface";

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ demo?: string | string[] }>;
}) {
  const { demo } = await searchParams;
  const demoPort = demo === "1" ? Number(process.env.DEMO_PORT || 8083) : undefined;
  return <CallInterface demoPort={demoPort} />;
}
