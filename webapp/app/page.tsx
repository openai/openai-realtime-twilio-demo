import CallInterface from "@/components/call-interface";

export default function Page({ searchParams }: { searchParams: { demo?: string } }) {
  const demoPort = searchParams.demo === "1" ? Number(process.env.DEMO_PORT || 8083) : undefined;
  return <CallInterface demoPort={demoPort} />;
}
