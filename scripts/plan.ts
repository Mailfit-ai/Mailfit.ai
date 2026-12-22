import { PATHS, PLANS } from "../shared/config.js";
import { openDb } from "../server/db/index.js";
import { quotaState, setOrgPlan } from "../server/billing/quota.js";

// Change an organization's plan by hand (no payment in this version).
//   npm run plan                      lists the organizations, their plan and the month's usage
//   npm run plan -- <email> <plan>    gives the plan (PLANS identifiers: free, v20, ...) to this user's organizations

const db = openDb(process.env.DB_FILE || PATHS.dbFile);
const [email, plan] = process.argv.slice(2);
const orgs = db.$client
  .prepare(
    `SELECT o.id, o.name, p.plan, group_concat(u.email, ', ') AS emails FROM "organization" o
     LEFT JOIN org_profiles p ON p.org_id = o.id LEFT JOIN "member" m ON m.organizationId = o.id LEFT JOIN "user" u ON u.id = m.userId
     GROUP BY o.id ORDER BY o.name`,
  )
  .all() as { id: string; name: string; plan: string; emails: string }[];

if (!email) {
  for (const o of orgs) {
    const q = quotaState(db, o.id, new Date());
    // Pending plan change request (Settings > Account).
    const asked = db.$client.prepare("SELECT to_plan FROM plan_requests WHERE org_id = ? AND status = 'pending'").get(o.id) as { to_plan: string } | undefined;
    console.log(
      `${o.name} (${o.id}) : offre ${q.plan}, ${q.used} personnalisations sur ${q.limit} ce mois-ci.${asked ? ` Demande en attente : ${asked.to_plan}.` : ""} Membres : ${o.emails}`,
    );
  }
  console.log(`Offres : ${PLANS.map((p) => `${p.id} = ${p.personalizationsPerMonth} personnalisations par mois, ${p.priceMonthlyEurHT} € HT`).join(" ; ")}`);
} else {
  const targets = orgs.filter((o) => (o.emails ?? "").split(", ").includes(email.toLowerCase()));
  if (!targets.length) throw new Error(`Aucune organisation pour ${email}`);
  for (const o of targets) {
    setOrgPlan(db, o.id, plan);
    // The pending request is marked as handled.
    db.$client.prepare("UPDATE plan_requests SET status = 'done', updated_at = ? WHERE org_id = ? AND status = 'pending'").run(new Date().toISOString(), o.id);
    console.log(`${o.name} : offre ${plan}`);
  }
}
db.$client.close();
