import bcrypt from 'bcryptjs';
import { eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import { z } from 'zod';
import { Events, type ApplicantRegisteredV1 } from '../../contracts/events';
import { resetTables } from '../../lib/consumers';
import { config } from '../../lib/config';
import { HttpError } from '../../lib/errors';
import { requireRole, requireSelfOrStaff, type Caller } from '../../lib/http';
import { publishEvent, publishEvents } from '../../lib/outbox';
import type { Runtime } from '../../lib/runtime';
import { applicants, staffUsers } from './schema';

const applicantInput = z.object({
  applicantId: z.string().min(1),
  rollNo: z.string().min(1),
  name: z.string().min(1),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  phone: z.string().min(8),
  whatsappOptIn: z.boolean(),
  districtPrefs: z.array(z.string()).length(3),
  departmentPrefs: z.array(z.string()).min(1).max(5),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
  feeWaiver: z.boolean(),
  appliedAt: z.string(),
});

type ApplicantRow = typeof applicants.$inferSelect;

function registeredEvent(a: ApplicantRow): ApplicantRegisteredV1 {
  return {
    applicantId: a.id,
    rollNo: a.rollNo,
    name: a.name,
    dob: a.dob,
    phone: a.phone,
    whatsappOptIn: a.whatsappOptIn,
    districtPrefs: a.districtPrefs,
    departmentPrefs: a.departmentPrefs,
    needsGroundFloor: a.needsGroundFloor,
    needsScribe: a.needsScribe || false,
    feeWaiver: a.feeWaiver,
    appliedAt: a.appliedAt.toISOString(),
    photoKey: a.photoKey,
    photoVersion: a.photoVersion,
  };
}

export function registerRoutes(app: Express, rt: Runtime): void {
  /** Login. Candidates: roll number + date of birth. Staff: username + password. */
  app.post('/auth/login', async (req, res) => {
    const body = z.object({ username: z.string(), password: z.string() }).parse(req.body);
    const [applicant] = await rt.db.select().from(applicants).where(eq(applicants.rollNo, body.username));
    if (applicant) {
      if (applicant.dob !== body.password) throw new HttpError(401, 'Wrong roll number or date of birth', 'bad_login');
      const who: Caller = { userId: applicant.rollNo, role: 'candidate', applicantId: applicant.id, rollNo: applicant.rollNo };
      res.json(who);
      return;
    }
    const [staff] = await rt.db.select().from(staffUsers).where(eq(staffUsers.username, body.username));
    if (!staff || !(await bcrypt.compare(body.password, staff.passwordHash))) {
      throw new HttpError(401, 'Wrong username or password', 'bad_login');
    }
    const who: Caller = {
      userId: staff.username,
      role: staff.role as Caller['role'],
      departmentCode: staff.departmentCode ?? undefined,
      hubCode: staff.hubCode ?? undefined,
    };
    res.json(who);
  });

  /**
   * Bulk import of applications (the board's application window feeds this).
   * Each applicant row and its applicant.registered event are written together.
   * Re-importing the same applicant ID is a no-op.
   */
  app.post('/admin/applicants/import', async (req, res) => {
    requireRole(req, 'controller');
    const list = z.array(applicantInput).max(5000).parse(req.body.applicants);
    let created = 0;
    await rt.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(applicants)
        .values(
          list.map((a) => ({
            id: a.applicantId,
            rollNo: a.rollNo,
            name: a.name,
            dob: a.dob,
            phone: a.phone,
            whatsappOptIn: a.whatsappOptIn,
            districtPrefs: a.districtPrefs,
            departmentPrefs: a.departmentPrefs,
            needsGroundFloor: a.needsGroundFloor || a.needsScribe,
            needsScribe: a.needsScribe,
            feeWaiver: a.feeWaiver,
            appliedAt: new Date(a.appliedAt),
          })),
        )
        .onConflictDoNothing()
        .returning();
      created = inserted.length;
      await publishEvents(
        tx,
        inserted.map((row) => ({ type: Events.ApplicantRegistered, payload: registeredEvent(row) })),
      );
    });
    res.json({ received: list.length, created });
  });

  app.get('/applicants/:id', async (req, res) => {
    const who = requireSelfOrStaff(req, req.params.id, 'controller', 'helpdesk');
    const [a] = await rt.db.select().from(applicants).where(eq(applicants.id, req.params.id));
    if (!a) throw new HttpError(404, 'No such applicant', 'not_found');
    if (who.role === 'helpdesk') {
      // Helpdesk sees enough to help, not the full record (invariant 10).
      res.json({ id: a.id, rollNo: a.rollNo, name: a.name, feeStatus: a.feeStatus, photoVersion: a.photoVersion });
      return;
    }
    res.json(a);
  });

  /** Upload a new photo (base64 PNG/JPEG). Only this candidate's admit card is regenerated. */
  app.put('/applicants/:id/photo', async (req, res) => {
    requireSelfOrStaff(req, req.params.id, 'controller');
    const image = Buffer.from(z.string().min(10).parse(req.body.imageBase64), 'base64');
    const [a] = await rt.db.select().from(applicants).where(eq(applicants.id, req.params.id));
    if (!a) throw new HttpError(404, 'No such applicant', 'not_found');
    const version = a.photoVersion + 1;
    const key = `photos/${a.id}/v${version}`;
    await rt.store.put(key, image, 'image/png');
    await rt.db.transaction(async (tx) => {
      // Conditional on the version we read, so two concurrent uploads cannot both win.
      const updated = await tx
        .update(applicants)
        .set({ photoKey: key, photoVersion: version })
        .where(sql`${applicants.id} = ${a.id} and ${applicants.photoVersion} = ${a.photoVersion}`)
        .returning();
      if (updated.length === 0) throw new HttpError(409, 'Photo changed meanwhile, try again', 'conflict');
      await publishEvent(tx, {
        type: Events.ApplicantPhotoUpdated,
        payload: { applicantId: a.id, photoKey: key, photoVersion: version },
      });
    });
    res.json({ photoVersion: version });
  });

  app.get('/applicants/:id/photo', async (req, res) => {
    requireSelfOrStaff(req, req.params.id, 'controller');
    const [a] = await rt.db.select().from(applicants).where(eq(applicants.id, req.params.id));
    if (!a?.photoKey) throw new HttpError(404, 'No photo', 'not_found');
    res.json({ url: await rt.store.downloadUrl(a.photoKey) });
  });

  app.post('/admin/staff', async (req, res) => {
    requireRole(req, 'controller');
    const body = z
      .array(z.object({ username: z.string(), password: z.string(), role: z.string(), departmentCode: z.string().optional(), hubCode: z.string().optional() }))
      .parse(req.body.users);
    for (const u of body) {
      await rt.db
        .insert(staffUsers)
        .values({ ...u, passwordHash: await bcrypt.hash(u.password, 8) })
        .onConflictDoNothing();
    }
    res.json({ ok: true });
  });

  app.post('/admin/reset', async (req, res) => {
    requireRole(req, 'controller');
    if (!config.allowReset()) throw new HttpError(403, 'Reset is disabled', 'forbidden');
    await resetTables(rt, ['applicants']); // staff logins are kept
    res.json({ ok: true });
  });
}
