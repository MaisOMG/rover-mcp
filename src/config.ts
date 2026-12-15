// ── Rover MCP — Config ────────────────────────────────────────────
// Single reader of process.env with typed defaults.
// Set these in your MCP server config (claude.json "env" section).
//
// Consumers (keep in sync): os-control.ts (allowScreenshot, python),
// vision-loop.ts (visionModel), captcha-solver.ts (captchaApiKey),
// clawbot-bridge.ts (clawbot*, mlSync), credential-vault.ts (envVarPrefix).
// index.ts / playwright-bridge.ts still read process.env directly for
// ROVER_CDP_PORT / ROVER_LICENSE_KEY / ANTHROPIC_API_KEY — see README.

export interface RoverConfig {
  // CDP / Browser
  cdpPort: number;               // ROVER_CDP_PORT (0 = auto)
  browserPath: string;           // ROVER_BROWSER_PATH (auto-detect if empty)
  userDataDir: string;           // ROVER_USER_DATA_DIR

  // Vision / AI
  anthropicApiKey: string;       // ANTHROPIC_API_KEY (must be sk-ant-api03-…, not an OAuth token)
  useVision: boolean;            // ROVER_USE_VISION
  visionModel: string;           // ROVER_VISION_MODEL (default chosen in vision-loop.ts)
  codivApiKey: string;           // CODIV_API_KEY, only used by explicit rover_decide calls
  jevBaseUrl: string;            // ROVER_JEV_BASE_URL
  jevModel: string;              // ROVER_JEV_MODEL
  toolDetail: "compact" | "full"; // ROVER_TOOL_DETAIL
  toolProfile: "all" | "lean";  // ROVER_TOOL_PROFILE
  jevCache: boolean;            // ROVER_JEV_CACHE

  // OS control
  python: string;                // ROVER_PYTHON — python3 with pyobjc (auto-detected if empty)

  // ML Cloud sync (opt-in)
  mlSync: boolean;               // ROVER_ML_SYNC / CLAWBOT_ML_SYNC
  mlServer: string;              // ROVER_ML_SERVER
  mlWallet: string;              // ROVER_ML_WALLET (public key for rewards)

  // Captcha
  captchaApiKey: string;         // CAPTCHA_API_KEY

  // Privacy
  allowScreenshot: boolean;      // ROVER_ALLOW_SCREENSHOT — skip permission dialog

  // Licensing
  licenseKey: string;            // ROVER_LICENSE_KEY

  // ClawBot integration
  clawbotEndpoint: string;       // CLAWBOT_ENDPOINT
  clawbotApiKey: string;         // CLAWBOT_API_KEY
}

function bool(val: string | undefined, defaultVal: boolean): boolean {
  if (val === undefined || val === "") return defaultVal;
  return val.toLowerCase() !== "false" && val !== "0";
}

export const config: RoverConfig = {
  cdpPort:          parseInt(process.env.ROVER_CDP_PORT || "0") || 0,
  browserPath:      process.env.ROVER_BROWSER_PATH ?? "",
  userDataDir:      process.env.ROVER_USER_DATA_DIR ?? "",
  anthropicApiKey:  process.env.ANTHROPIC_API_KEY ?? "",
  useVision:        bool(process.env.ROVER_USE_VISION, true),
  visionModel:      process.env.ROVER_VISION_MODEL ?? "",
  codivApiKey:      process.env.CODIV_API_KEY ?? "",
  jevBaseUrl:       process.env.ROVER_JEV_BASE_URL ?? "https://api.codiv.ai",
  jevModel:         process.env.ROVER_JEV_MODEL ?? "openjev-latest",
  toolDetail:       process.env.ROVER_TOOL_DETAIL === "full" ? "full" : "compact",
  toolProfile:      process.env.ROVER_TOOL_PROFILE === "lean" ? "lean" : "all",
  jevCache:         bool(process.env.ROVER_JEV_CACHE, true),
  python:           process.env.ROVER_PYTHON ?? "",
  mlSync:           bool(process.env.ROVER_ML_SYNC, false) || bool(process.env.CLAWBOT_ML_SYNC, false),
  mlServer:         process.env.ROVER_ML_SERVER ?? "",
  mlWallet:         process.env.ROVER_ML_WALLET ?? process.env.CLAWBOT_REWARD_WALLET ?? "",
  allowScreenshot:  bool(process.env.ROVER_ALLOW_SCREENSHOT, false),
  captchaApiKey:    process.env.CAPTCHA_API_KEY ?? "",
  licenseKey:       process.env.ROVER_LICENSE_KEY ?? "",
  clawbotEndpoint:  process.env.CLAWBOT_ENDPOINT ?? "",
  clawbotApiKey:    process.env.CLAWBOT_API_KEY ?? "",
};

// Safe view for returning to the agent — booleans only for secrets, never values.
export function safeConfig(): Record<string, string | boolean | number> {
  return {
    cdpPort:         config.cdpPort,
    browserPath:     config.browserPath || "(auto-detect)",
    useVision:       config.useVision,
    visionModel:     config.visionModel || "(default)",
    python:          config.python || "(auto-detect)",
    mlSync:          config.mlSync,
    mlServer:        config.mlServer,
    hasMlWallet:     config.mlWallet !== "",
    allowScreenshot: config.allowScreenshot,
    hasAnthropicKey: config.anthropicApiKey !== "",
    hasCodivKey:     config.codivApiKey !== "",
    jevModel:        config.jevModel,
    toolDetail:      config.toolDetail,
    toolProfile:     config.toolProfile,
    jevCache:        config.jevCache,
    anthropicKeyLooksLikeOAuth: config.anthropicApiKey.startsWith("sk-ant-oat"),
    hasCaptchaKey:   config.captchaApiKey !== "",
    hasLicenseKey:   config.licenseKey !== "",
    hasClawbot:      config.clawbotEndpoint !== "",
  };
}
