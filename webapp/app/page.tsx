import CallInterface from "@/components/call-interface";

export default function Page({ searchParams }: { searchParams: { demo?: string } }) {
  return <CallInterface demo={searchParams.demo === "1"} />;
}
