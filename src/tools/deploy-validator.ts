import { defineTool } from "@flue/runtime";
import * as v from "valibot";
import { VERIFYX_SERVICES, validateDeployedService } from "../deploy-check.mjs";

const SERVICE_KEYS = Object.keys(VERIFYX_SERVICES).join(", ");

export const validateDeploymentTool = defineTool({
  name: "validate_deployment",
  description: `Validate a deployed VerifyX Cloudflare Worker using live HTTPS health/OIDC/JWKS/security-header probes and (when CLOUDFLARE_READONLY_API_TOKEN is set) read-only Cloudflare \`cf\` CLI deployment inspection. Known services: ${SERVICE_KEYS}. Optionally pass a tenant slug instead to check https://{tenant}.verifyx.tanver.xyz.`,
  input: v.object({
    service: v.optional(v.string(), "platform-idp"),
    tenant: v.optional(v.string()),
    includeCloudflareApi: v.optional(v.boolean(), true),
  }),
  async run({ data, log }) {
    log.info(
      `Validating deployed VerifyX target: ${data.tenant ? `tenant:${data.tenant}` : data.service}`
    );
    const report = await validateDeployedService({
      service: data.service,
      tenant: data.tenant ?? null,
      includeCloudflareApi: data.includeCloudflareApi,
    });
    return { output: report };
  },
});
