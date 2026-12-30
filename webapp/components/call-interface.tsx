"use client";

import React, { useState, useEffect } from "react";
import TopBar from "@/components/top-bar";
import ChecklistAndConfig from "@/components/checklist-and-config";
import SessionConfigurationPanel, { Config } from "@/components/session-configuration-panel";
import Transcript from "@/components/transcript";
import FunctionCallsPanel from "@/components/function-calls-panel";
import { Item } from "@/components/types";
import handleRealtimeEvent from "@/lib/handle-realtime-event";
import PhoneNumberChecklist from "@/components/phone-number-checklist";
import { Button } from "@/components/ui/button";

const CallInterface = ({ demoPort }: { demoPort?: number }) => {
  const demo = demoPort !== undefined;
  const [selectedPhoneNumber, setSelectedPhoneNumber] = useState("");
  const [allConfigsReady, setAllConfigsReady] = useState(demo);
  const [items, setItems] = useState<Item[]>([]);
  const [panelVersion, setPanelVersion] = useState(0);
  const [active, setActive] = useState(false);
  const [saved, setSaved] = useState<Config>();
  const [voices, setVoices] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [ws, setWs] = useState<WebSocket | null>(null);
  const address = `127.0.0.1:${demoPort ?? 8082}`;

  useEffect(() => {
    if (!allConfigsReady) return;
    let socket: WebSocket;
    let retry: ReturnType<typeof setTimeout>;
    let disposed = false;

    function connect() {
      socket = new WebSocket(`ws://${address}/logs`);
      socket.onmessage = (event) => {
        if (disposed) return;
        const data = JSON.parse(event.data);
        if (data.type === "bridge.ready" || data.type === "session.created") {
          setPanelVersion(version => version + 1);
        }
        if (data.type === "bridge.ready") {
          setWs(socket);
          setActive(data.active);
          // Older bridges only accept the original five voices.
          setVoices(data.voices ?? ["ash", "ballad", "coral", "sage", "verse"]);
          setError("");
        }
        if (data.type === "bridge.ready" || data.type === "bridge.saved") {
          setSaved(data.config);
        }
        if (data.type === "session.created" || data.type === "bridge.saved") setError("");
        if (data.type === "session.created") setActive(true);
        if (data.type === "bridge.ended") setActive(false);
        if (data.type === "error") setError(data.error?.message || "Realtime error");
        if (data.type === "bridge.ended" && data.error) setError(data.error);
        handleRealtimeEvent(data, setItems);
      };
      socket.onclose = (event) => {
        if (disposed) return;
        setWs(null);
        if (event.code === 4001) {
          setError("Control moved to another tab. Reload to reconnect.");
          return;
        }
        retry = setTimeout(connect, 1500);
      };
    }
    connect();
    return () => {
      disposed = true;
      clearTimeout(retry);
      socket.close();
      setWs(null);
    };
  }, [allConfigsReady, address]);

  return (
    <div className="h-screen bg-white flex flex-col">
      {!demo && (
        <ChecklistAndConfig
          ready={allConfigsReady}
          setReady={setAllConfigsReady}
          selectedPhoneNumber={selectedPhoneNumber}
          setSelectedPhoneNumber={setSelectedPhoneNumber}
        />
      )}
      <TopBar />
      {error && (
        <p role="alert" className="px-4 py-2 text-red-700">
          {error}
        </p>
      )}
      {allConfigsReady && !ws && !error && (
        <p role="status" className="px-4 py-2 text-muted-foreground">
          {demo
            ? "Waiting for the local simulator. Run npm run demo in websocket-server."
            : "Reconnecting to the bridge…"}
        </p>
      )}
      <div className="flex-grow p-4 min-h-0 flex flex-col">
        <div className="grid grid-cols-12 gap-4 h-full">
          <div className="col-span-3 flex flex-col h-full overflow-hidden">
            {saved && ws && (
              <SessionConfigurationPanel
                address={address}
                saved={saved}
                voices={voices}
                connected={!!ws}
                onSave={(config) => {
                  if (ws?.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: "session.update", session: config }));
                  }
                }}
              />
            )}
          </div>
          <div className="col-span-6 flex flex-col gap-4 h-full overflow-hidden">
            {demo ? (
              <div className="rounded-xl border p-4 flex flex-wrap items-center gap-2">
                <div className="mr-auto">
                  <strong>Offline demo</strong>
                  <p className="text-sm text-muted-foreground" role="status">
                    {active ? "Simulation running" : "Ready to simulate a call"}
                  </p>
                </div>
                {["Start", "Interrupt", "Tool", "End"].map((action) => (
                  <Button
                    key={action}
                    size="sm"
                    variant={action === "Start" ? "default" : "outline"}
                    disabled={!ws || (action !== "Start" && !active)}
                    onClick={() => ws?.send(JSON.stringify({ type: "demo", action }))}
                  >
                    {action}
                  </Button>
                ))}
              </div>
            ) : (
              <PhoneNumberChecklist
                selectedPhoneNumber={selectedPhoneNumber}
                allConfigsReady={allConfigsReady}
                setAllConfigsReady={setAllConfigsReady}
              />
            )}
            <Transcript items={items} />
          </div>
          <div className="col-span-3 flex flex-col h-full overflow-hidden">
            <FunctionCallsPanel key={panelVersion} items={items} ws={ws} />
          </div>
        </div>
      </div>
    </div>
  );
};

export default CallInterface;
