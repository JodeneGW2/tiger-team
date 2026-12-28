import { GUILD_TIME_ZONE } from '@tiger/core/raid-schedule';
import { loadPublicData } from './public-data.ts';

export const publicData = await loadPublicData();

export const raidDate = new Intl.DateTimeFormat('en-US', { timeZone: GUILD_TIME_ZONE, year: 'numeric', month: 'short', day: 'numeric' });
