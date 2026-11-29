/*
 * Limey V1, a modification for Discord's desktop app
 * Copyright (c) 2026 Limey V1 contributors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import "./styles.css";

import * as DataStore from "@api/DataStore";
import { definePluginSettings } from "@api/Settings";
import { BaseText } from "@components/BaseText";
import { Button } from "@components/Button";
import { Divider } from "@components/Divider";
import { Channel, Message } from "@limeyV1/discord-types";
import { debounce } from "@shared/debounce";
import { Devs } from "@utils/constants";
import { classNameFactory } from "@utils/css";
import definePlugin, { OptionType } from "@utils/types";
import {
    ChannelStore,
    GuildStore,
    MessageActions,
    Modal,
    openModal,
    PresenceStore,
    showToast,
    UserStore,
    useState
} from "@webpack/common";

const cl = classNameFactory("vc-awayDigest-");

const STATE_KEY = "AwayDigest_state_v1";
const MAX_ENTRIES = 300;

interface DigestEntry {
    channelId: string;
    messageId: string;
    guildId: string | null;
    channelName: string;
    authorId: string;
    authorName: string;
    content: string;
    timestamp: number;
    kind: "dm" | "mention";
}

interface DigestState {
    /** null means not collecting; "manual" keeps collecting even when you are online. */
    mode: "auto" | "manual" | null;
    awaySince: number | null;
    entries: DigestEntry[];
    lastDigestAt: number | null;
}

const settings = definePluginSettings({
    autoIdle: {
        type: OptionType.BOOLEAN,
        description: "Start collecting by itself when your status goes idle",
        default: true,
    },
    openOnReturn: {
        type: OptionType.BOOLEAN,
        description: "Open the digest when you come back instead of only showing a toast",
        default: true,
    },
    includeDms: {
        type: OptionType.BOOLEAN,
        description: "Include direct messages and group DMs",
        default: true,
    },
    includeMentions: {
        type: OptionType.BOOLEAN,
        description: "Include messages that mention you in servers",
        default: true,
    },
    includeEveryone: {
        type: OptionType.BOOLEAN,
        description: "Count @everyone and @here pings as mentions of you",
        default: false,
    },
    ignoreBots: {
        type: OptionType.BOOLEAN,
        description: "Ignore messages from bots",
        default: true,
    },
});

let state: DigestState = { mode: null, awaySince: null, entries: [], lastDigestAt: null };

const save = debounce(() => void DataStore.set(STATE_KEY, state), 400);

function beginCollecting(mode: "auto" | "manual") {
    if (state.mode) return;

    state.mode = mode;
    state.awaySince = Date.now();
    state.entries = [];
    save();

    if (mode === "manual") showToast("AwayDigest is collecting", "success");
}

function endCollecting() {
    if (!state.mode) {
        showToast("AwayDigest is not collecting", "failure");
        return;
    }

    const { entries } = state;
    state.mode = null;
    state.lastDigestAt = Date.now();
    save();

    if (entries.length === 0) {
        showToast("Nothing arrived while you were away", "message");
        return;
    }

    const channelCount = new Set(entries.map(entry => entry.channelId)).size;
    showToast(
        `${entries.length} message${entries.length === 1 ? "" : "s"} in ${channelCount} channel${channelCount === 1 ? "" : "s"} while you were away`,
        "success"
    );

    if (settings.store.openOnReturn) openDigestModal();
}

/**
 * Only used once on start: Discord fires IDLE events while running, but a session that
 * survived a restart has no event to tell us whether you are still away.
 */
function reconcileAfterRestart() {
    if (state.mode !== "auto") return;

    const me = UserStore.getCurrentUser();
    const status = me ? PresenceStore.getStatus(me.id) : "unknown";

    // "offline"/"unknown" only mean the gateway is not ready, not that you are back.
    if (status !== "idle" && status !== "offline" && status !== "unknown") endCollecting();
}

function channelLabel(channel: Channel, authorName: string) {
    if (channel.isGroupDM()) return channel.name ? `Group DM · ${channel.name}` : "Group DM";
    if (channel.isDM()) {
        const myId = UserStore.getCurrentUser()?.id;
        const otherId = channel.recipients?.find(id => id !== myId);
        const other = otherId ? UserStore.getUser(otherId)?.username : null;
        return `DM · ${other ?? authorName}`;
    }

    const guild = channel.guild_id ? GuildStore.getGuild(channel.guild_id) : null;
    return guild ? `${guild.name} › #${channel.name}` : `#${channel.name}`;
}

function summarise(message: Message) {
    const content = message.content?.trim();
    if (content) return content.length > 180 ? `${content.slice(0, 180)}…` : content;

    const attachments = message.attachments?.length ?? 0;
    if (attachments) return `[${attachments} attachment${attachments === 1 ? "" : "s"}]`;
    if (message.stickers?.length) return "[sticker]";
    return "[no text]";
}

function recordMessage(message: Message, channelId: string) {
    const me = UserStore.getCurrentUser();
    if (!me || !message.author || message.author.id === me.id) return;
    if (settings.store.ignoreBots && message.author.bot) return;

    const channel = ChannelStore.getChannel(channelId);
    if (!channel) return;

    const isDm = channel.isDM() || channel.isGroupDM();
    const directMention = (message.mentioned && !message.mentionEveryone) || !!message.mentions?.includes(me.id);
    const everyoneMention = message.mentionEveryone && settings.store.includeEveryone;

    if (isDm) {
        if (!settings.store.includeDms) return;
    } else if (!settings.store.includeMentions || !(directMention || everyoneMention)) {
        return;
    }

    if (state.entries.some(entry => entry.messageId === message.id)) return;

    const authorName = message.author.globalName ?? message.author.username;
    const timestamp = message.timestamp ? new Date(message.timestamp).getTime() : Date.now();

    state.entries.push({
        channelId,
        messageId: message.id,
        guildId: channel.guild_id ?? null,
        channelName: channelLabel(channel, authorName),
        authorId: message.author.id,
        authorName,
        content: summarise(message),
        timestamp,
        kind: isDm ? "dm" : "mention",
    });

    if (state.entries.length > MAX_ENTRIES) {
        state.entries.splice(0, state.entries.length - MAX_ENTRIES);
    }

    save();
}

function groupEntries(entries: DigestEntry[]) {
    const groups = new Map<string, DigestEntry[]>();
    for (const entry of entries) {
        const list = groups.get(entry.channelId);
        if (list) list.push(entry);
        else groups.set(entry.channelId, [entry]);
    }
    return [...groups.entries()];
}

function digestSummary() {
    if (state.entries.length === 0) return "Nothing was collected";

    const channelCount = new Set(state.entries.map(entry => entry.channelId)).size;
    const since = state.awaySince ? ` · since ${new Date(state.awaySince).toLocaleString()}` : "";
    return `${state.entries.length} message${state.entries.length === 1 ? "" : "s"} in ${channelCount} channel${channelCount === 1 ? "" : "s"}${since}`;
}

function DigestContent({ onClose }: { onClose: () => void; }) {
    const [entries, setEntries] = useState<DigestEntry[]>(state.entries);

    if (entries.length === 0) {
        return (
            <div className={cl("empty")}>
                <BaseText size="sm">Nothing was collected this time.</BaseText>
                <Button onClick={onClose}>Close</Button>
            </div>
        );
    }

    return (
        <div className={cl("root")}>
            {groupEntries(entries).map(([channelId, list]) => (
                <div className={cl("group")} key={channelId}>
                    <div className={cl("group-header")}>
                        <BaseText size="sm" weight="semibold">{list[0].channelName}</BaseText>
                        <span className={cl("muted")}>{list.length}</span>
                    </div>
                    {list.map(entry => (
                        <button
                            type="button"
                            className={cl("entry")}
                            key={entry.messageId}
                            onClick={() => {
                                onClose();
                                MessageActions.jumpToMessage({
                                    channelId: entry.channelId,
                                    messageId: entry.messageId,
                                    flash: true,
                                });
                            }}
                        >
                            <span className={cl("entry-meta")}>
                                {entry.authorName} · {new Date(entry.timestamp).toLocaleTimeString()}
                            </span>
                            <span className={cl("entry-content")}>{entry.content}</span>
                        </button>
                    ))}
                </div>
            ))}

            <Divider />

            <div className={cl("footer")}>
                <Button
                    variant="secondary"
                    onClick={() => {
                        state.entries = [];
                        save();
                        setEntries([]);
                        showToast("Digest cleared", "success");
                    }}
                >
                    Clear
                </Button>
                <Button onClick={onClose}>Close</Button>
            </div>
        </div>
    );
}

function openDigestModal() {
    openModal(props => (
        <Modal
            {...props}
            title="While you were away"
            subtitle={digestSummary()}
        >
            <DigestContent onClose={props.onClose} />
        </Modal>
    ));
}

export default definePlugin({
    name: "AwayDigest",
    description: "Collects your DMs and mentions while you are idle or away, then shows one summary when you come back instead of a stream of pings.",
    tags: ["Notifications", "Utility"],
    authors: [Devs.Limey],
    permissions: [
        {
            id: "readMessages",
            title: "Read message contents",
            description: "Reads incoming messages to tell whether they are a DM or a mention of you, and keeps a short snippet for the digest.",
            risk: "Message text from the channels you are pinged in is stored locally until you clear the digest.",
        },
        {
            id: "localDataStore",
            title: "Store data locally",
            description: "Keeps the digest and the away start time on your device so a restart does not lose it.",
            risk: "The digest persists on this device between sessions.",
        },
    ],
    settings,

    toolboxActions: {
        "AwayDigest: start collecting"() {
            beginCollecting("manual");
        },
        "AwayDigest: stop collecting and show the digest"() {
            endCollecting();
        },
        "AwayDigest: show the last digest"() {
            openDigestModal();
        },
    },

    flux: {
        IDLE({ idle }: { idle: boolean; }) {
            if (idle) {
                if (settings.store.autoIdle) beginCollecting("auto");
            } else if (state.mode === "auto") {
                endCollecting();
            }
        },

        MESSAGE_CREATE({ message, channelId, optimistic, type }: { message: Message; channelId: string; optimistic: boolean; type: string; }) {
            if (!state.mode) return;
            if (optimistic || type !== "MESSAGE_CREATE" || message?.state === "SENDING") return;
            recordMessage(message, channelId);
        },
    },

    async start() {
        const stored = await DataStore.get<DigestState>(STATE_KEY);

        if (stored && typeof stored === "object") {
            state = {
                mode: stored.mode === "auto" || stored.mode === "manual" ? stored.mode : null,
                awaySince: typeof stored.awaySince === "number" ? stored.awaySince : null,
                entries: Array.isArray(stored.entries) ? stored.entries.slice(-MAX_ENTRIES) : [],
                lastDigestAt: typeof stored.lastDigestAt === "number" ? stored.lastDigestAt : null,
            };
        }

        reconcileAfterRestart();
    },

    stop() {
        state.mode = null;
        void DataStore.set(STATE_KEY, state);
    },
});
