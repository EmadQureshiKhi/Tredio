"use client";
import { useMemo } from "react";
import { shortAddress } from "@/lib/format";
import { BOT_ACCOUNT, type CopyLeader, useCopyLeaders, useLeaderboard } from "@/features/autopilot/shared/data";
import { channelName, isSignalLeader, signalIdentity, useSignalChannels } from "@/features/signals/data";

/**
 * Who a copy leader is: the Tredio bot, a trader's trading account (the indexer's traders by
 * realized PnL), or a paid signals channel (`signals:<identity>`), whose signals Autopilot copies
 * while early access lasts. A follow names the leader's trading account itself.
 */
export type DirectoryLeader = CopyLeader;

export function useLeaderDirectory() {
  const board = useCopyLeaders();
  const channels = useSignalChannels();
  // A trader's caller handle, where the trader linked one, names the trader.
  const callers = useLeaderboard();
  return useMemo(() => {
    const channel = (leader: string) => (isSignalLeader(leader) ? (channels.data?.channels.find((c) => c.leader === signalIdentity(leader)) ?? null) : null);
    const leaders: DirectoryLeader[] = (board.data?.leaders ?? []).filter((l) => l.account !== BOT_ACCOUNT);
    const byAddress = new Map(leaders.map((l) => [l.account, l]));
    const handles = new Map((callers.data?.callers ?? []).filter((c) => c.linked_account && c.handle).map((c) => [c.linked_account!, `@${c.handle}`]));
    const isBot = (address: string | null | undefined) => Boolean(address) && BOT_ACCOUNT !== null && address === BOT_ACCOUNT;
    const leader = (address: string) => byAddress.get(address) ?? null;
    return {
      loading: board.isLoading,
      error: board.error,
      botAddress: BOT_ACCOUNT,
      isBot,
      leader,
      isSignals: isSignalLeader,
      channel,
      name: (address: string) => (isSignalLeader(address) ? `${channelName(channel(address), signalIdentity(address))} signals` : isBot(address) ? "Tredio bot" : (handles.get(address) ?? shortAddress(address))),
      /** The leader's profile in the app: a signals channel's caller, or the trading account's record. */
      href: (address: string) => `/c/${isSignalLeader(address) ? signalIdentity(address) : address}`,
      /** The bot, then the traders with the best realized PnL. */
      featured: (limit = 9): Array<{ address: string; leader: DirectoryLeader | null }> => [
        ...(BOT_ACCOUNT ? [{ address: BOT_ACCOUNT, leader: null }] : []),
        ...leaders.slice(0, limit).map((l) => ({ address: l.account, leader: l })),
      ],
    };
  }, [board.data, board.isLoading, board.error, channels.data, callers.data]);
}
