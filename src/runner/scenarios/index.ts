import type { Scenario } from '../scenario';
import { scenario1 } from './s01-payment';
import { scenario2 } from './s02-allocation';
import { scenario3 } from './s03-centre-cancel';
import { scenario4 } from './s04-admit-crash';
import { scenario5 } from './s05-photo-update';
import { scenario6 } from './s06-download-rush';
import { scenario7 } from './s07-hub-upload';
import { scenario8 } from './s08-review-queue';
import { scenario9 } from './s09-objections';
import { scenario10 } from './s10-revised-key';
import { scenario11 } from './s11-scoring-crash';
import { scenario12 } from './s12-publication';
import { scenario13 } from './s13-sms-fallback';
import { scenario14 } from './s14-normalisation-fix';
import { scenario15 } from './s15-late-attendance';
import { scenario16 } from './s16-corrupt-sheet';
import { scenario17 } from './s17-event-versions';
import { scenario18 } from './s18-merit-rebuild';

export const scenarios: Scenario[] = [
  scenario1, scenario2, scenario3, scenario4, scenario5, scenario6, scenario7, scenario8, scenario9, scenario10, scenario11, scenario12, scenario13, scenario14, scenario15, scenario16, scenario17, scenario18,
].sort((a, b) => a.id - b.id);
