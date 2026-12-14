import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createGatewayServer } from "./server.js";

// stdout is the MCP channel: never print anything else there. Logs go to stderr.
const server = createGatewayServer();
await server.connect(new StdioServerTransport());
console.error("authorize-everything gateway ready");
