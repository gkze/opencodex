import type { Channel, Installer } from "./index";
import type { UpdateCheckResult } from "./check-types";
export const forkReleaseUrl: string;
export const forkUpdateMessage: string;
export function isForkVersion(version: string): boolean;
export function forkUpdateCheckResult(currentVersion: string, channel: Channel, installer: Installer): UpdateCheckResult | null;
