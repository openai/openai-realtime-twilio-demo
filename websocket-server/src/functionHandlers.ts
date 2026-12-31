import type { FunctionHandler } from "./types.ts";

const functions: FunctionHandler[] = [];

functions.push({
  schema: {
    name: "get_weather_from_coords",
    type: "function",
    description: "Get the current weather",
    parameters: {
      type: "object",
      properties: {
        latitude: {
          type: "number",
        },
        longitude: {
          type: "number",
        },
      },
      required: ["latitude", "longitude"],
    },
  },
  handler: async (args, signal) => {
    if (!args || typeof args !== "object" ||
        !("latitude" in args) || !Number.isFinite(args.latitude) ||
        !("longitude" in args) || !Number.isFinite(args.longitude)) {
      throw new Error("Invalid coordinates");
    }
    const response = await fetch(
      `https://api.open-meteo.com/v1/forecast?latitude=${args.latitude}&longitude=${args.longitude}&current=temperature_2m,wind_speed_10m&hourly=temperature_2m,relative_humidity_2m,wind_speed_10m`,
      { signal }
    );
    if (!response.ok) throw new Error("Weather lookup failed");
    const data = await response.json();
    const currentTemp = data.current?.temperature_2m;
    return JSON.stringify({ temp: currentTemp });
  },
});

export default functions;
