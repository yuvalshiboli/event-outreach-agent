import { FIT_CONFIG, type Seniority } from "./config.js";

export interface FitFactor {
  factor: string;
  points: number;
  max: number;
  reason: string;
}

export interface FitResult {
  score: number; // 0-100
  factors: FitFactor[];
}

export interface FitInput {
  seniority: Seniority;
  interests: string[];
  country: string;
  profileFetched: boolean;
  painPoint: string | null;
  painPoints: number;
  bioPresent: boolean;
}

export const SENIORITY_LABEL: Record<Seniority, string> = {
  c_level: "C-level (CEO, CRO, CMO)",
  vp: "VP",
  director: "Director or Head of",
  manager: "Manager",
  lead: "Lead, Principal or Staff",
  ic: "Individual contributor",
};

/** Rule-based fit score, 0-100. Always returns the reasons behind the number. */
export function scoreFit(a: FitInput): FitResult {
  const w = FIT_CONFIG.weights;
  const factors: FitFactor[] = [];

  const sen = w.seniority[a.seniority];
  factors.push({
    factor: "seniority",
    points: sen,
    max: w.seniorityMax,
    reason: `Seniority: ${SENIORITY_LABEL[a.seniority]}`,
  });

  const wanted = new Set(FIT_CONFIG.coreTopics.map((t) => t.toLowerCase()));
  const matched = a.interests.filter((i) => wanted.has(i.toLowerCase()));
  const interestPts = Math.min(matched.length * w.interestPerMatch, w.interestMax);
  factors.push({
    factor: "interests",
    points: interestPts,
    max: w.interestMax,
    reason: matched.length
      ? `Interested in core topics: ${matched.join(", ")}`
      : !a.profileFetched
        ? "Profile not fetched yet, so interests are unknown"
        : a.interests.length === 0
          ? "No interests listed on the profile"
          : "None of the core topics in their interests",
  });

  factors.push({
    factor: "pain_point",
    points: a.painPoints,
    max: FIT_CONFIG.painPointMax,
    reason: a.painPoint
      ? `Bonus: bio points to a need the company helps with (${a.painPoint})`
      : a.bioPresent
        ? "No bonus: no matching need found in the bio"
        : "No bonus: no bio on the profile",
  });

  const home = w.homeMarket;
  if (home) {
    const inHome = a.country === home.country;
    factors.push({
      factor: "location",
      points: inHome ? home.points : 0,
      max: home.points,
      reason: inHome ? `Based in the home market (${home.country})` : `Not in the home market (${home.country}), small bonus only`,
    });
  }

  const score = Math.min(100, factors.reduce((sum, f) => sum + f.points, 0));
  return { score, factors };
}
