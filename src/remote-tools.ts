import { readFile } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { type GarminTools, MODEL_ONLY } from "./tools";

export function registerRemoteTools(server: McpServer, tools: GarminTools): void {
  server.registerTool(
    "getActivityFitFile",
    {
      _meta: MODEL_ONLY,
      description: [
        "Return the ORIGINAL .FIT file of an activity (second-by-second HR, cadence, speed, laps).",
        "The text part is JSON with activityId, bytes and the file as base64; the resource part has",
        "the same file as a blob. Use it only when the user wants the file itself: getActivityLaps and",
        "getActivitySets already read it.",
      ].join("\n"),
      inputSchema: z.object({ activityId: z.number().int().describe("Garmin activity id") }),
    },
    async ({ activityId }) => {
      const data = await readFile(await tools.fetchFit(activityId));
      const base64 = data.toString("base64");
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ activityId, bytes: data.length, base64 }),
          },
          {
            type: "resource",
            resource: {
              uri: `garmin://activities/${activityId}.fit`,
              mimeType: "application/vnd.ant.fit",
              blob: base64,
            },
          },
        ],
      };
    },
  );
}
