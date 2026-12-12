import type { ConnectionView } from "./connection-contract.js";
/** Stable disclosure text shared by the UI and execution boundary. */
export function cloudExportText(
  profile: {
    id: string;
    name: string;
    modelProfileId: string;
    role: string;
    methodology: string;
    knowledge: { name: string; text: string }[];
  },
  instruction: string,
  connection?: ConnectionView,
) {
  return JSON.stringify(
    {
      agentId: profile.id,
      agentName: profile.name,
      model: connection?.status.model ?? profile.modelProfileId,
      ...(connection
        ? {
            connection: {
              id: connection.id,
              revision: connection.status.revision,
              provider: connection.status.provider,
              maxPricePerMillionUSD: connection.status.maxPricePerMillionUSD,
            },
          }
        : {}),
      role: profile.role,
      methodology: profile.methodology,
      knowledge: profile.knowledge,
      task: instruction,
    },
    null,
    2,
  );
}
