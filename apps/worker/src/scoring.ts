/** Deterministic lead scoring, per PRD §8. */
const ICP_INDUSTRIES = new Set(["saas", "software", "e-commerce", "dtc", "ecommerce"]);
const ICP_EMPLOYEES = [20, 200] as const;

export interface ScoreInput {
  industry?: string | null;
  employee_count?: number | null;
  funding_stage?: string | null;
  hiring_signals?: string[];
  news_triggers?: string[];
  email_verified?: boolean;
  linkedin_url?: string | null;
  has_prior_engagement?: boolean;
}

export function score(input: ScoreInput) {
  const hiring = input.hiring_signals ?? [];
  const news = input.news_triggers ?? [];

  let fit = 0;
  if (input.industry) fit += ICP_INDUSTRIES.has(input.industry.trim().toLowerCase()) ? 15 : 5;
  const n = input.employee_count;
  if (n !== null && n !== undefined) {
    if (n >= ICP_EMPLOYEES[0] && n <= ICP_EMPLOYEES[1]) fit += 15;
    else if (n > 0) fit += 5;
  }
  const fit_score = Math.min(fit, 30);
  const intent_score = Math.min((input.funding_stage ? 8 : 0) + Math.min(8 * hiring.length, 17), 25);
  const marketing = hiring.some((s) => /market|growth/i.test(s));
  const gap_score = Math.min((marketing ? 12 : 0) + (news.length ? 8 : 0), 20);
  const contactability_score = Math.min((input.email_verified ? 8 : 0) + (input.linkedin_url ? 7 : 0), 15);
  const engagement_score = input.has_prior_engagement ? 10 : 0;
  const total_score = fit_score + intent_score + gap_score + contactability_score + engagement_score;
  const tier = total_score >= 70 ? "hot" : total_score >= 40 ? "warm" : "cool";
  return { fit_score, intent_score, gap_score, contactability_score, engagement_score, total_score, tier };
}
