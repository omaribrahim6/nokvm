import { z } from "zod";

/** `autonomous-lab` is the name `full-access` had before 2026-12-23; existing configs keep working. */
export const PolicyModeSchema = z
  .enum(["observe", "standard", "owner-approved", "full-access", "autonomous-lab"])
  .transform((mode) => (mode === "autonomous-lab" ? "full-access" : mode));

export type PolicyMode = z.infer<typeof PolicyModeSchema>;

export const BackendTypeSchema = z.enum([
  "auto",
  "rfb",
  "driverkit",
  "cgevent",
]);

export type BackendType = z.infer<typeof BackendTypeSchema>;

export const SafeHostSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-zA-Z0-9._:[\]-]+$/, "Host contains disallowed characters")
  .refine((v) => !v.startsWith("-"), "Host must not start with '-'");

export const SafeSshUserSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9._-]+$/, "SSH user contains disallowed characters")
  .refine((v) => !v.startsWith("-"), "SSH user must not start with '-'");

export const SafePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => !/[\0\r\n]/.test(v), "Path must not contain NUL or newline characters");

export const SafePowerPlugUrlSchema = z
  .string()
  .url()
  .refine((raw) => {
    try {
      const parsed = new URL(raw);
      return (parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password;
    } catch {
      return false;
    }
  }, "Power plug URL must use http: or https: without embedded credentials");

export const HomeAssistantEntityIdSchema = z
  .string()
  .regex(/^[a-z_][a-z0-9_]*\.[a-z0-9_]+$/, "Home Assistant entityId must match domain.entity_name");

export const SecretRefSchema = z.discriminatedUnion("source", [
  z.object({
    source: z.literal("env"),
    varName: z.string().min(1).regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  }),
  z.object({
    source: z.literal("file"),
    path: SafePathSchema,
  }),
  z.object({
    source: z.literal("keychain"),
    service: SafePathSchema,
    account: SafePathSchema,
  }),
  z.object({
    source: z.literal("op"),
    reference: z.string().startsWith("op://").refine((v) => !/[\0\r\n]/.test(v)),
  }),
]);

export type SecretRef = z.infer<typeof SecretRefSchema>;

export const PowerPlugConfigSchema = z.object({
  provider: z.enum(["shelly-gen2", "tasmota", "home-assistant", "generic-http"]),
  url: SafePowerPlugUrlSchema,
  switchId: z.number().int().min(0).max(16).optional(),
  entityId: HomeAssistantEntityIdSchema.optional(),
  authTokenRef: SecretRefSchema.optional(),
});

export type PowerPlugConfig = z.infer<typeof PowerPlugConfigSchema>;

export const AppLoginNameSchema = z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/);

/** A saved password that is only typed into the app matching a code-signing requirement. */
export const AppLoginSchema = z.object({
  requirement: z.string().min(1).refine((v) => !/[\0\r\n]/.test(v)),
  passwordRef: SecretRefSchema,
});

export const TargetConfigSchema = z.object({
  id: z.string().min(1).regex(/^[a-zA-Z0-9._-]+$/),
  /** Overrides the config-wide `policyMode` for this Mac. */
  policyMode: PolicyModeSchema.optional(),
  mode: z.enum(["local", "ssh"]).default("local"),
  host: SafeHostSchema.default("127.0.0.1"),
  sshUser: SafeSshUserSchema.optional(),
  sshPort: z.number().int().min(1).max(65535).default(22),
  sshIdentityFile: SafePathSchema.optional(),
  sshHostKeyStrict: z.boolean().default(true),
  macAddress: z.string().optional(),
  wolBroadcastAddress: z.string().optional(),
  powerPlug: PowerPlugConfigSchema.optional(),
  rfbHost: SafeHostSchema.default("127.0.0.1"),
  rfbPort: z.number().int().min(1).max(65535).default(5900),
  rfbTunnelOverSsh: z.boolean().default(true),
  rfbAllowInsecureAuth: z.boolean().default(false),
  rfbAllowPlaintextLan: z.boolean().default(false),
  rfbUsername: z.string().optional(),
  rfbPasswordRef: SecretRefSchema.optional(),
  loginPasswordRef: SecretRefSchema.optional(),
  appLogins: z.record(AppLoginNameSchema, AppLoginSchema).default({}),
  keychainPath: SafePathSchema.default("~/Library/Keychains/login.keychain-db"),
  preferredBackend: BackendTypeSchema.default("auto"),
  macosHelperPath: SafePathSchema.optional(),
  vhidHelperPath: SafePathSchema.optional(),
});

export type TargetConfig = z.infer<typeof TargetConfigSchema>;

export const SystemPolicyConfigSchema = z.object({
  version: z.literal(1).default(1),
  policyMode: PolicyModeSchema.default("owner-approved"),
  leasesFile: SafePathSchema.optional(),
  ownerKeyFile: SafePathSchema.optional(),
  ownerPublicKeyFile: SafePathSchema.optional(),
  ownerAuthTokenFile: SafePathSchema.optional(),
  systemKillSwitchFile: SafePathSchema.optional(),
  auditLogFile: SafePathSchema.optional(),
});

export type SystemPolicyConfig = z.infer<typeof SystemPolicyConfigSchema>;

export const T3NoKVMConfigSchema = z.object({
  version: z.literal(1).default(1),
  defaultTarget: z.string().default("local"),
  policyMode: PolicyModeSchema.default("owner-approved"),
  killSwitchFile: SafePathSchema.optional(),
  systemKillSwitchFile: SafePathSchema.optional(),
  ownerKeyFile: SafePathSchema.optional(),
  ownerPublicKeyFile: SafePathSchema.optional(),
  ownerAuthTokenFile: SafePathSchema.optional(),
  auditLogFile: SafePathSchema.optional(),
  leasesFile: SafePathSchema.optional(),
  targets: z.record(z.string(), TargetConfigSchema).default({
    local: {
      id: "local",
      mode: "local",
      host: "127.0.0.1",
      sshPort: 22,
      sshHostKeyStrict: true,
      rfbHost: "127.0.0.1",
      rfbPort: 5900,
      rfbTunnelOverSsh: false,
      rfbAllowInsecureAuth: false,
      rfbAllowPlaintextLan: false,
      appLogins: {},
      keychainPath: "~/Library/Keychains/login.keychain-db",
      preferredBackend: "auto",
    },
  }),
});

export type T3NoKVMConfig = z.infer<typeof T3NoKVMConfigSchema>;
