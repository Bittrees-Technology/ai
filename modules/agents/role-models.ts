import { canonical } from "../contracts/canonical-json.js";
import { modelProfileSchema } from "../contracts/index.js";
import { Ollama, type PinnedModel } from "../models/ollama.js";
import {
  AgentProfiles,
  RoleRoutingError,
  type AgentRole,
  type TaskKind,
} from "./profiles.js";

type Pin = { role: AgentRole; model: PinnedModel };
/** One job's immutable role/model pins. Never authorizes source operations. */
export class RoleModels {
  private models = new Map<string, Pin>();
  constructor(
    private profiles: AgentProfiles,
    private runtime: Ollama,
    private model: (id: string) => unknown,
    private projectId: string,
    readonly pins: Record<string, Pin>,
  ) {}
  role(kind: TaskKind) {
    return this.profiles.resolveRole("crm-project-work", kind, this.projectId);
  }
  private currentModel(role: AgentRole) {
    try {
      return modelProfileSchema.parse(this.model(role.modelProfileId));
    } catch {
      throw new RoleRoutingError(
        `Role routing held: ${role.slug} model profile missing or invalid`,
      );
    }
  }
  async pin(kind: TaskKind, signal: AbortSignal) {
    const role = this.role(kind);
    const old = Object.hasOwn(this.pins, role.slug)
      ? this.pins[role.slug]
      : undefined;
    const profile = this.currentModel(role);
    if (
      old &&
      (canonical(old.role) !== canonical(role) ||
        canonical(old.model.profile) !== canonical(profile))
    )
      throw new RoleRoutingError(
        `Role routing held: ${role.slug} role or model profile changed mid-job; start a new reviewed job`,
      );
    let model: PinnedModel;
    try {
      model = await this.runtime.pinForRole(profile, signal);
    } catch (error) {
      signal.throwIfAborted();
      throw new RoleRoutingError(
        `Role routing held: ${role.slug} local model unavailable or changed; review its pin`,
      );
    }
    if (
      canonical(this.role(kind)) !== canonical(role) ||
      canonical(this.currentModel(role)) !== canonical(profile)
    )
      throw new RoleRoutingError(
        `Role routing held: ${role.slug} role or model changed while pinning`,
      );
    if (old && old.model.digest !== model.digest)
      throw new RoleRoutingError(
        `Role routing held: ${role.slug} model digest changed mid-job; start a new reviewed job`,
      );
    const key = role.slug + ":" + model.digest;
    // Retain the runtime's in-memory pin identity (ProfiledOllama bypass marker).
    const pin = this.models.get(key) ?? { role, model };
    this.models.set(key, pin);
    this.pins[role.slug] = pin;
    return pin;
  }
  async verify(kind: TaskKind, slug: string, signal: AbortSignal) {
    const pin = await this.pin(kind, signal);
    if (pin.role.slug !== slug)
      throw new RoleRoutingError(
        "Role routing held: task role assignment changed mid-job",
      );
    return pin;
  }
}
