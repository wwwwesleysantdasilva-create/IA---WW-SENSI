import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  PermissionsBitField
} from "discord.js";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MAX_ACTIVE_LESSONS_IN_PROMPT = 40;
const MAX_PROMPT_CHARS = 4500;
const PASSIVE_LEARN_DELAY_MS = 10 * 60 * 1000; // 10 min após última msg da equipe

const safeParseJson = (raw = "") => {
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
};

export const createLearningManager = ({
  client,
  askGemini,
  knowledge,
  salesKb,
  staffRoleId,
  dataDir = "./data",
  learningChannelId = ""
}) => {
  // Garante diretório persistente (com fallback seguro se o Volume ainda não estiver montado)
  let activeDir = dataDir;
  try {
    mkdirSync(activeDir, { recursive: true });
  } catch (e) {
    console.warn(`⚠️ Não consegui criar ${activeDir} (${e.message}). Usando ./data.`);
    activeDir = "./data";
    mkdirSync(activeDir, { recursive: true });
  }

  const filePath = join(activeDir, "aprendizado.json");

  const loadStore = () => {
    if (!existsSync(filePath)) return { version: 1, seq: 0, lessons: [] };
    try {
      const data = JSON.parse(readFileSync(filePath, "utf8"));
      if (!Array.isArray(data.lessons)) return { version: 1, seq: 0, lessons: [] };
      return { version: 1, seq: Number(data.seq) || data.lessons.length, lessons: data.lessons };
    } catch (e) {
      console.error("❌ Erro ao ler aprendizado.json:", e.message);
      return { version: 1, seq: 0, lessons: [] };
    }
  };

  let store = loadStore();

  const saveStore = () => {
    try {
      const tmp = `${filePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(store, null, 2), "utf8");
      renameSync(tmp, filePath);
    } catch (e) {
      console.error("❌ Erro ao salvar aprendizado.json:", e.message);
    }
  };

  const nextId = () => {
    store.seq += 1;
    return `L-${String(store.seq).padStart(4, "0")}`;
  };

  const isStaffMember = (member) =>
    (!!staffRoleId && !!member?.roles?.cache?.has(staffRoleId)) ||
    !!member?.permissions?.has(PermissionsBitField.Flags.ManageMessages);

  const passiveTimers = new Map(); // threadId -> timeout
  const analyzedLastMsg = new Map(); // threadId -> último messageId já analisado
  const staffTrack = new Map(); // threadId -> Set(userId) de membros da equipe que falaram

  const markStaffParticipant = (threadId, userId) => {
    if (!staffTrack.has(threadId)) staffTrack.set(threadId, new Set());
    staffTrack.get(threadId).add(userId);
  };

  // Bloco injetado no prompt com apenas as lições APROVADAS
  const getApprovedPromptBlock = (mode = "ticket") => {
    const allowedScopes = mode === "sales" ? ["vendas", "ambos"] : ["suporte", "ambos"];
    const approved = store.lessons
      .filter((l) => l.status === "approved" && allowedScopes.includes(l.scope))
      .slice(-MAX_ACTIVE_LESSONS_IN_PROMPT);

    if (!approved.length) return "";

    const lines = [];
    let total = 0;
    for (const l of approved) {
      const line = `- [${l.id} | ${l.category}] ${l.title}: ${l.rule}`;
      if (total + line.length > MAX_PROMPT_CHARS) break;
      lines.push(line);
      total += line.length;
    }

    if (!lines.length) return "";

    return (
      `[MEMÓRIA APRENDIDA E APROVADA PELA EQUIPE]\n` +
      `Use as lições abaixo como complemento real de atendimento e estilo da equipe. ` +
      `Elas nunca sobrescrevem políticas fixas (sem reembolso, segredo do pack, fichas do catálogo e preços).\n` +
      lines.join("\n")
    );
  };

  const getLearningChannel = async () => {
    if (!learningChannelId) return null;
    try {
      return await client.channels.fetch(learningChannelId);
    } catch (e) {
      console.warn("⚠️ Não consegui acessar LEARNING_CHANNEL_ID:", e.message);
      return null;
    }
  };

  const logModeration = async (title, details) => {
    const ch = await getLearningChannel();
    if (!ch?.isTextBased?.()) return;
    await ch
      .send({
        content: `**[${title}]**\n${details}`.slice(0, 1900),
        allowedMentions: { parse: [] }
      })
      .catch(() => {});
  };

  const postApprovalCard = async (lesson) => {
    const ch = await getLearningChannel();
    if (!ch?.isTextBased?.()) {
      console.warn("⚠️ LEARNING_CHANNEL_ID não configurado: lição salva como pendente sem envio para revisão.");
      return;
    }

    const embed = new EmbedBuilder()
      .setTitle(`Nova lição sugerida (${lesson.id})`)
      .setColor(0xf59e0b)
      .addFields(
        { name: "Título", value: lesson.title.slice(0, 256) },
        { name: "Regra / Aprendizado", value: lesson.rule.slice(0, 1024) },
        { name: "Escopo", value: `\`${lesson.scope}\``, inline: true },
        { name: "Categoria", value: `\`${lesson.category}\``, inline: true },
        { name: "Origem", value: `${lesson.sourceLabel} (${lesson.threadName || "tópico"})`, inline: true }
      )
      .setFooter({ text: lesson.reason ? `Motivo: ${lesson.reason.slice(0, 180)}` : "Aguardando revisão da equipe" });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`learn_approve:${lesson.id}`)
        .setLabel("Aprovar")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`learn_reject:${lesson.id}`)
        .setLabel("Rejeitar")
        .setStyle(ButtonStyle.Danger)
    );

    await ch.send({ embeds: [embed], components: [row] }).catch((e) => {
      console.error("❌ Erro ao enviar card de aprovação:", e.message);
    });
  };

  const EXTRACTOR_PROMPT = `Você é o analista de aprendizado contínuo da Gen (IA da WW SENSI).
Leia a transcrição de um atendimento real (suporte ou vendas) e decida se existe alguma LIÇÃO NOVA E REUTILIZÁVEL para melhorar futuros atendimentos.

REGRAS RÍGIDAS DE SEGURANÇA:
1. SÓ extraia algo se for realmente NOVO (não coberto pela base oficial nem pelas lições já aprovadas) e ÚTIL para atendimentos futuros: por exemplo, uma nova solução técnica de iOS que a equipe aplicou, uma objeção de venda bem contornada, uma forma mais humana e eficaz que a equipe conduziu um cliente difícil ou uma dúvida recorrente.
2. Se o atendimento foi rotineiro, já coberto pela base, inconclusivo ou específico de um único pedido, responda exatamente: {"lessons": []}
3. NUNCA inclua dados pessoais ou sensíveis: nomes de clientes, chaves Pix, valores pagos individuais, IDs de pedido, links de Telegram ou comprovantes.
4. NUNCA crie lições que violem o segredo interno dos packs, que prometam reembolso/reenvio de link ou que inventem preços/recursos fora do catálogo.
5. Extraia no máximo 2 lições curtas, diretas e acionáveis, em português do Brasil, sem emojis.

Responda APENAS com JSON válido neste formato:
{
  "lessons": [
    {
      "scope": "suporte" | "vendas" | "ambos",
      "category": "uma ou duas palavras (ex: iOS, vendas, objeção, atalhos, postura)",
      "title": "título curto (até 60 caracteres)",
      "rule": "instrução clara e reutilizável (até 300 caracteres)",
      "reason": "por que isso ajuda em atendimentos futuros (até 140 caracteres)"
    }
  ]
}`;

  const analyzeThreadNow = async (thread, mode = "ticket", origin = "equipe", force = false) => {
    if (!learningChannelId) return { extracted: 0, reason: "LEARNING_CHANNEL_ID não configurado." };

    try {
      const fetched = await thread.messages.fetch({ limit: 40 });
      const ordered = [...fetched.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
      if (ordered.length < 3) return { extracted: 0, reason: "Conversa muito curta." };

      const lastMsgId = ordered[ordered.length - 1].id;
      if (!force && analyzedLastMsg.get(thread.id) === lastMsgId) {
        return { extracted: 0, reason: "Já analisado até esta mensagem." };
      }
      analyzedLastMsg.set(thread.id, lastMsgId);

      const trackedStaff = staffTrack.get(thread.id) || new Set();
      let hasHumanStaff = false;
      const lines = [];

      for (const m of ordered) {
        const content = (m.content || "").trim();
        if (!content) continue;
        if (/^!aprender\b/i.test(content)) continue;
        if (/^\[ATENDIMENTO (ENCERRADO|CONCLUÍDO)/i.test(content)) continue;

        let speaker = "CLIENTE";
        if (m.author.id === client.user.id) {
          speaker = "GEN (IA)";
        } else if (m.author.bot) {
          speaker = "OUTRO_BOT";
        } else {
          const member = m.member || thread.guild?.members?.cache?.get(m.author.id);
          if (trackedStaff.has(m.author.id) || isStaffMember(member)) {
            speaker = "EQUIPE (HUMANO)";
            hasHumanStaff = true;
          }
        }
        lines.push(`${speaker}: ${content.slice(0, 600)}`);
      }

      if (lines.length < 3) return { extracted: 0, reason: "Poucas mensagens úteis." };

      const transcript = lines.join("\n").slice(0, 6000);
      const existingSummary = store.lessons
        .filter((l) => l.status !== "rejected")
        .slice(-50)
        .map((l) => `- [${l.status}] ${l.title}: ${l.rule}`)
        .join("\n");

      const rejectedSummary = store.lessons
        .filter((l) => l.status === "rejected")
        .slice(-20)
        .map((l) => `- ${l.title}`)
        .join("\n");

      const contextText =
        `TIPO DE TÓPICO: ${mode === "sales" ? "Carrinho de Vendas" : "Ticket de Suporte"}\n` +
        `ORIGEM: ${hasHumanStaff ? "Teve intervenção da equipe humana" : "Conduzido pela IA"}\n\n` +
        `LIÇÕES JÁ EXISTENTES (não repetir):\n${existingSummary || "(nenhuma)"}\n\n` +
        `LIÇÕES REJEITADAS ANTERIORMENTE (não sugerir de novo):\n${rejectedSummary || "(nenhuma)"}\n\n` +
        `RESUMO DA BASE ATUAL (não repetir o que já está aqui):\n` +
        `${(mode === "sales" ? salesKb : knowledge).slice(0, 4500)}\n\n` +
        `TRANSCRIÇÃO DO ATENDIMENTO:\n${transcript}`;

      const raw = await askGemini([{ role: "user", text: contextText }], {
        system: EXTRACTOR_PROMPT,
        clock: false,
        temperature: 0.15
      });

      const parsed = safeParseJson(raw);
      const list = Array.isArray(parsed?.lessons) ? parsed.lessons.slice(0, 2) : [];
      if (!list.length) return { extracted: 0, reason: "Nenhuma lição nova encontrada." };

      let created = 0;
      for (const item of list) {
        const title = String(item.title || "").trim().slice(0, 80);
        const rule = String(item.rule || "").trim().slice(0, 400);
        if (!title || !rule) continue;

        const scope = ["suporte", "vendas", "ambos"].includes(item.scope)
          ? item.scope
          : mode === "sales"
          ? "vendas"
          : "suporte";

        const lesson = {
          id: nextId(),
          status: "pending",
          scope,
          category: String(item.category || "geral").trim().slice(0, 30),
          title,
          rule,
          reason: String(item.reason || "").trim().slice(0, 180),
          source: hasHumanStaff ? "equipe" : origin,
          sourceLabel: hasHumanStaff ? "Atendimento da Equipe" : "Atendimento da IA",
          threadId: thread.id,
          threadName: (thread.name || "").slice(0, 80),
          createdAt: new Date().toISOString()
        };

        store.lessons.push(lesson);
        saveStore();
        await postApprovalCard(lesson);
        created += 1;
      }

      return { extracted: created, reason: created ? "Enviado para aprovação." : "Nada válido." };
    } catch (e) {
      console.error("❌ Erro ao extrair aprendizado:", e.message);
      return { extracted: 0, reason: e.message };
    }
  };

  const schedulePassiveLearning = (thread, mode = "ticket", origin = "equipe", delayMs = PASSIVE_LEARN_DELAY_MS) => {
    if (!learningChannelId || !thread?.id) return;
    const old = passiveTimers.get(thread.id);
    if (old) clearTimeout(old);

    const timer = setTimeout(() => {
      passiveTimers.delete(thread.id);
      analyzeThreadNow(thread, mode, origin, false).catch(() => {});
    }, delayMs);

    passiveTimers.set(thread.id, timer);
  };

  const handleButtonInteraction = async (interaction) => {
    if (!interaction.isButton()) return false;
    const id = interaction.customId || "";
    if (!id.startsWith("learn_approve:") && !id.startsWith("learn_reject:")) return false;

    if (!isStaffMember(interaction.member)) {
      await interaction.reply({ content: "Apenas a equipe pode revisar lições.", ephemeral: true }).catch(() => {});
      return true;
    }

    const [action, lessonId] = id.split(":");
    const lesson = store.lessons.find((l) => l.id === lessonId);
    if (!lesson) {
      await interaction.reply({ content: `Lição \`${lessonId}\` não encontrada.`, ephemeral: true }).catch(() => {});
      return true;
    }

    const approved = action === "learn_approve";
    lesson.status = approved ? "approved" : "rejected";
    lesson.reviewedBy = interaction.user.tag;
    lesson.reviewedAt = new Date().toISOString();
    saveStore();

    const updatedEmbed = EmbedBuilder.from(interaction.message.embeds[0] || new EmbedBuilder())
      .setColor(approved ? 0x22c55e : 0xef4444)
      .setFooter({
        text: `${approved ? "APROVADA" : "REJEITADA"} por ${interaction.user.username} — ${
          approved ? "ativa imediatamente na Gen" : "descartada"
        }`
      });

    const disabledRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`done_approve:${lesson.id}`)
        .setLabel(approved ? "Aprovada" : "Aprovar")
        .setStyle(ButtonStyle.Success)
        .setDisabled(true),
      new ButtonBuilder()
        .setCustomId(`done_reject:${lesson.id}`)
        .setLabel(!approved ? "Rejeitada" : "Rejeitar")
        .setStyle(ButtonStyle.Danger)
        .setDisabled(true)
    );

    await interaction.update({ embeds: [updatedEmbed], components: [disabledRow] }).catch(() => {});
    return true;
  };

  // Comandos rápidos da equipe:
  // - Em qualquer ticket/carrinho: !aprender (extrai lições daquele tópico na hora e envia para aprovação)
  // - No canal LEARNING_CHANNEL_ID: !ensinar [suporte|vendas|ambos] <regra> | !licoes | !remover <ID>
  const handleLearningCommand = async (msg, mode = null) => {
    const content = (msg.content || "").trim();
    if (!content.startsWith("!")) return false;
    if (!isStaffMember(msg.member)) return false;

    // !aprender dentro de um ticket ou carrinho
    if (/^!aprender$/i.test(content) && (mode === "ticket" || mode === "sales")) {
      await msg.delete().catch(() => {});
      const res = await analyzeThreadNow(msg.channel, mode, "equipe", true);
      if (res.extracted === 0) {
        await logModeration(
          "ANÁLISE MANUAL (!aprender)",
          `Tópico: **${msg.channel.name}** — ${res.reason}`
        );
      }
      return true;
    }

    // Comandos administrativos apenas no canal privado de aprendizado
    if (!learningChannelId || msg.channelId !== learningChannelId) return false;

    if (/^!licoes$/i.test(content)) {
      const approved = store.lessons.filter((l) => l.status === "approved");
      if (!approved.length) {
        await msg.reply({ content: "Nenhuma lição aprovada ainda.", allowedMentions: { parse: [] } });
        return true;
      }
      const list = approved
        .map((l) => `\`${l.id}\` **[${l.scope} | ${l.category}]** ${l.title} — ${l.rule}`)
        .join("\n")
        .slice(0, 1900);
      await msg.reply({ content: `**Lições ativas (${approved.length}):**\n${list}`, allowedMentions: { parse: [] } });
      return true;
    }

    const remMatch = content.match(/^!remover\s+(L-\d+)$/i);
    if (remMatch) {
      const targetId = remMatch[1].toUpperCase();
      const idx = store.lessons.findIndex((l) => l.id === targetId);
      if (idx === -1) {
        await msg.reply({ content: `Lição \`${targetId}\` não encontrada.`, allowedMentions: { parse: [] } });
        return true;
      }
      const [removed] = store.lessons.splice(idx, 1);
      saveStore();
      await msg.reply({
        content: `Lição \`${removed.id}\` (**${removed.title}**) removida da memória.`,
        allowedMentions: { parse: [] }
      });
      return true;
    }

    const teachMatch = content.match(/^!ensinar\s+(?:(suporte|vendas|ambos)\s+)?([\s\S]+)$/i);
    if (teachMatch) {
      const scope = (teachMatch[1] || "ambos").toLowerCase();
      const rule = teachMatch[2].trim().slice(0, 400);
      if (!rule) return true;

      const lesson = {
        id: nextId(),
        status: "approved",
        scope,
        category: "manual",
        title: rule.split(/[.!?\n]/)[0].slice(0, 60),
        rule,
        reason: "Adicionada manualmente pela equipe",
        source: "manual",
        sourceLabel: "Manual",
        createdAt: new Date().toISOString(),
        reviewedBy: msg.author.tag,
        reviewedAt: new Date().toISOString()
      };
      store.lessons.push(lesson);
      saveStore();

      await msg.reply({
        content: `Lição \`${lesson.id}\` salva e ativada para **${scope}**: ${lesson.rule}`,
        allowedMentions: { parse: [] }
      });
      return true;
    }

    return false;
  };

  return {
    getApprovedPromptBlock,
    schedulePassiveLearning,
    analyzeThreadNow,
    handleButtonInteraction,
    handleLearningCommand,
    markStaffParticipant,
    logModeration
  };
};