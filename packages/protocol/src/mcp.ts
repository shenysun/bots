import { ARTIFACT_MCP_SERVER_NAME } from './artifacts.js';
import { SELF_CONFIG_MCP_SERVER_NAME } from './self-config.js';

export const COMPUTER_MCP_SERVER_NAME = 'computer';

export const RESERVED_MCP_SERVER_SLUGS = [
  SELF_CONFIG_MCP_SERVER_NAME,
  COMPUTER_MCP_SERVER_NAME,
  ARTIFACT_MCP_SERVER_NAME,
] as const;
