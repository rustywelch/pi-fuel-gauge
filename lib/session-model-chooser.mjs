const ENTRY = "session-model-choices";
const ROLES = ["delegate", "scout", "worker", "researcher", "reviewer", "oracle", "evidence-auditor"];
const emptyChoices = () => ({ roles: {} });
const modelKey = (model) => model ? `${model.provider}/${model.id}` : undefined;

function restoreChoices(entries) {
	for (const entry of [...entries].reverse()) {
		if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
		const data = entry.data;
		if (!data || typeof data !== "object" || !data.roles || typeof data.roles !== "object" || Array.isArray(data.roles)) return emptyChoices();
		const roles = Object.fromEntries(Object.entries(data.roles).filter(([role, model]) =>
			/^[a-zA-Z0-9_-]+$/.test(role) && typeof model === "string" && model.includes("/")));
		return { roles, ...(typeof data.shared === "string" && data.shared.includes("/") ? { shared: data.shared } : {}) };
	}
	return emptyChoices();
}

function applyChoices(input, choices) {
	if (input.action) return;
	if (choices.shared) input.model = choices.shared;
	const applyChild = (child) => {
		if (!child || typeof child !== "object" || typeof child.agent !== "string") return;
		const model = Object.hasOwn(choices.roles, child.agent) ? choices.roles[child.agent] : choices.shared;
		if (model) child.model = model;
	};
	applyChild(input);
	const groups = [input.tasks, input.chain];
	if (input.workflow === "parallel") groups.push(input.args?.tasks);
	if (input.workflow === "chain") groups.push(input.args?.steps);
	for (const group of groups) if (Array.isArray(group)) group.forEach(applyChild);
}

/** Session-local preferences: no settings, provider or credential files are written. */
export function registerSessionModelChooser(pi) {
	let choices = emptyChoices();
	const summary = () => [
		...(choices.shared ? [`Subagent default: ${choices.shared}`] : []),
		...Object.entries(choices.roles).map(([role, model]) => `${role}: ${model}`),
	].join("; ");

	async function chooseModels(ctx) {
		if (!ctx.hasUI) return;
		if (!ctx.isIdle()) {
			ctx.ui.notify("Choose models after the current turn finishes.", "info");
			return;
		}
		const models = ctx.modelRegistry.getAvailable();
		if (!models.length) {
			ctx.ui.notify("No authenticated models are available.", "error");
			return;
		}
		const labels = models.map((model) => `${modelKey(model)} — ${model.name ?? model.id}`);
		const keep = `Keep current (${modelKey(ctx.model) ?? "configured default"})`;
		const main = await ctx.ui.select("Main agent model — this session", [keep, ...labels]);
		if (main === undefined) return;
		const mainModel = main === keep ? ctx.model : models[labels.indexOf(main)];
		if (!mainModel) return;

		const selectModel = async (title) => {
			const selected = await ctx.ui.select(title, labels);
			return selected === undefined ? undefined : modelKey(models[labels.indexOf(selected)]);
		};
		const mode = await ctx.ui.select("Subagent models — this session", [
			"Configured role defaults", "Same as main agent", "Choose one model for all", "Choose by role",
		]);
		if (mode === undefined) return;
		const next = emptyChoices();
		if (mode === "Same as main agent") next.shared = modelKey(mainModel);
		else if (mode === "Choose one model for all") {
			next.shared = await selectModel("Model for all subagents");
			if (!next.shared) return;
		} else if (mode === "Choose by role") {
			next.roles = { ...choices.roles };
			for (;;) {
				let role = await ctx.ui.select("Choose a role to set; Done keeps other role defaults", ["Done", ...ROLES, "Other role…"]);
				if (role === undefined) return;
				if (role === "Done") break;
				if (role === "Other role…") {
					role = await ctx.ui.input("Role name", "For example: reviewer-codex");
					if (!role) continue;
					if (!/^[a-zA-Z0-9_-]+$/.test(role)) {
						ctx.ui.notify("Use a role name with letters, numbers, underscores or hyphens.", "error");
						continue;
					}
				}
				const model = await selectModel(`Model for ${role}`);
				if (model) next.roles = { ...next.roles, [role]: model };
			}
		} else if (mode !== "Configured role defaults") return;

		if (main !== keep && !await pi.setModel(mainModel)) {
			ctx.ui.notify("The main model could not be selected. Check its provider sign-in.", "error");
			return;
		}
		choices = next;
		pi.appendEntry(ENTRY, choices);
		ctx.ui.setStatus("session-models", summary() || "Subagents: configured defaults");
		ctx.ui.notify("Session model choices applied. Use /session-models to change them.", "info");
	}

	pi.on("session_start", async (event, ctx) => {
		choices = restoreChoices(ctx.sessionManager.getBranch());
		if (event.reason === "reload") return;
		// RPC begins reading stdin after session_start returns. Awaiting a dialog
		// here would prevent its response from ever reaching the UI handler.
		if (ctx.mode === "rpc") {
			void chooseModels(ctx).catch(() => ctx.ui.notify("Could not open the model chooser. Use /session-models to retry.", "error"));
		} else await chooseModels(ctx);
	});
	pi.registerCommand("session-models", {
		description: "Choose the main and subagent models for this session",
		handler: async (_args, ctx) => chooseModels(ctx),
	});
	pi.on("tool_call", (event) => {
		if (event.toolName === "subagent" && event.input && typeof event.input === "object") applyChoices(event.input, choices);
	});
	pi.on("before_agent_start", (event) => {
		const selected = summary();
		if (!selected) return;
		return { systemPrompt: `${event.systemPrompt}\n\nSession model choices: ${selected}. Use these model IDs for delegated work. Explicit launches inside custom workflow scripts should follow these choices too. Other roles retain their configured defaults.` };
	});
}
