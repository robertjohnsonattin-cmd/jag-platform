/**
 * Owner morning brief — formatting rules that Meta enforces on template
 * variables (lib/owner-brief.ts). Pure unit tests, no database.
 */

import { briefTemplateParams, briefHasItems, briefAsText, type OwnerBrief } from '../lib/owner-brief';

const base: OwnerBrief = {
  dateLabel: 'Wed, 21 Oct',
  rentLate: { count: 0, totalTtd: 0 },
  slipsToConfirm: 0, waApprovals: 0, urgentRepairs: 0,
  expensesToApprove: 0, expenseDrafts: 0, leasesEnding60d: 0, insuranceRenewals: 0,
};

describe('owner brief', () => {
  it('a quiet day has nothing to send', () => {
    expect(briefHasItems(base)).toBe(false);
  });

  it('any single item makes it worth sending', () => {
    expect(briefHasItems({ ...base, expenseDrafts: 1 })).toBe(true);
    expect(briefHasItems({ ...base, rentLate: { count: 2, totalTtd: 8300 } })).toBe(true);
  });

  it('produces exactly the 8 template variables, none empty or multi-line', () => {
    const p = briefTemplateParams({ ...base, rentLate: { count: 2, totalTtd: 8300 }, expensesToApprove: 1, expenseDrafts: 3 });
    expect(p).toHaveLength(8);
    for (const v of p) {
      expect(v.length).toBeGreaterThan(0);
      expect(v).not.toMatch(/[\n\t]|\s{5,}/);
    }
    expect(p[1]).toBe('2 (TT$8,300)');
    expect(p[5]).toBe('1 to approve, 3 drafts');
  });

  it('a failed source shows as "?" rather than a misleading 0', () => {
    const p = briefTemplateParams({ ...base, rentLate: null, slipsToConfirm: null });
    expect(p[1]).toBe('?');
    expect(p[2]).toBe('?');
  });

  it('text fallback carries the same numbers', () => {
    const txt = briefAsText({ ...base, urgentRepairs: 4 });
    expect(txt).toContain('Urgent repairs (P1/P2): 4');
    expect(txt).toContain('https://jagcorporate.com');
  });
});
