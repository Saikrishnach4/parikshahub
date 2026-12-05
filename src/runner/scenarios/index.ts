import type { Scenario } from '../scenario';
import { scenario1 } from './s01-payment';
import { scenario2 } from './s02-allocation';
import { scenario4 } from './s04-admit-crash';
import { scenario7 } from './s07-hub-upload';
import { scenario10 } from './s10-revised-key';

export const scenarios: Scenario[] = [scenario1, scenario2, scenario4, scenario7, scenario10].sort((a, b) => a.id - b.id);
