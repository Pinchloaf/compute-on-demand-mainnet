// Deterministic prompt set for the V-03/V-06 judge bench: 200 prompts across QA, code, summaries and JSON extraction.
// No randomness: the same list every run, so recorded fixtures stay comparable.
const COUNTRIES = ["France", "Japan", "Brazil", "Kenya", "Canada", "Australia", "Egypt", "Norway", "Mexico", "India", "Peru", "Vietnam", "Poland", "Morocco", "Chile", "Thailand", "Ireland", "Argentina", "Turkey", "Iceland"];
const CONCEPTS = ["photosynthesis", "inflation", "public-key cryptography", "the water cycle", "plate tectonics", "compound interest", "vaccination", "a hash table", "the greenhouse effect", "supply and demand", "black holes", "natural selection", "TCP handshakes", "the immune system", "recursion in programming", "electric motors", "tides", "blockchain consensus", "antibiotic resistance", "the Doppler effect"];
const CATEGORIES = ["sorting algorithms", "renewable energy sources", "Renaissance painters", "programming languages for data science", "types of clouds", "noble gases", "Greek gods", "chess openings", "musical instruments in an orchestra", "bones in the human arm", "planets with rings", "kinds of bread", "database types", "classic board games", "volcanoes in the world", "famous bridges", "machine learning models", "spices used in curry", "ocean currents", "computer input devices"];
const LANGS = ["Python", "JavaScript", "Go", "Rust", "C"];
const TASKS = ["returns the n-th Fibonacci number iteratively", "checks whether a string is a palindrome ignoring case", "counts the vowels in a string", "returns the largest element of an integer array", "reverses a singly linked list", "converts Celsius to Fahrenheit", "removes duplicate values from a list while keeping order", "computes the greatest common divisor of two integers", "checks whether a number is prime", "merges two sorted arrays into one sorted array"];
const PARAS = [
  "The town of Millbrook voted on Tuesday to replace its 1962 water treatment plant. The new plant will cost 14 million dollars, be paid for with a 20-year bond, and is expected to open in 2029. Residents will see water bills rise by about 6 dollars a month. Opponents argued the old plant could be repaired for 5 million dollars.",
  "Researchers at a coastal university tracked 312 loggerhead turtles with satellite tags over four years. They found that females returned to within 2 kilometres of their birth beach 87 percent of the time, and that warmer sand produced more female hatchlings. The team warns that rising temperatures could leave some colonies with almost no males.",
  "A bakery chain called Crumb & Co reported quarterly revenue of 48 million dollars, up 9 percent from last year. Sales of sourdough rose sharply while cake sales fell. The company plans to open 12 new stores in the Midwest and to close 3 underperforming locations in Florida. Its chief executive said flour costs had finally stabilised.",
  "The Kestrel-2 rover drove 1.4 kilometres across a dry lake bed on Mars last month, its longest drive yet. Its drill collected two rock cores that contain layered clay, which forms in standing water. Mission scientists say the samples will be sealed and left at a depot for a future return mission planned for the 2030s.",
  "A city library replaced late fees with a reading-hours program in 2024. Instead of paying, borrowers can log time spent reading to children at the library. Returns of overdue books rose by 30 percent, and 1,800 families joined the program in its first year. Other libraries in the state are now studying the idea.",
  "An open-source database project released version 5.0 with a new storage engine that compresses data by about 40 percent. The release drops support for 32-bit systems and changes the default port. Users upgrading from version 4 must run a migration tool, which the maintainers say takes about one hour per terabyte.",
  "Farmers in a river valley switched 600 hectares from flood irrigation to drip lines over three seasons. Water use fell by half and tomato yields rose 15 percent, but the upfront cost of 2,500 dollars per hectare was a barrier for small farms. A regional co-operative now offers loans that are repaid from the water savings.",
  "A marathon in a mountain city was moved from August to October after two years of extreme heat. Organisers capped the field at 9,000 runners, added six water stations and introduced a rule that runners must reach the halfway point within three hours. Registration sold out in eleven minutes.",
  "A small electronics maker recalled 45,000 portable chargers after reports that 23 units overheated while charging phones overnight. No injuries were reported. Customers can return the chargers to any store for a full refund or a replacement model with an added temperature sensor.",
  "The national weather service introduced a new heat warning scale with five levels, replacing the old two-level system. Level 3 and above now trigger automatic opening of public cooling centres. The service said the change is based on hospital data showing that health risks start at lower temperatures for older adults.",
];
const SUMMARY_ASKS = ["Summarize the following text in one sentence.", "List the three most important facts from this text as short bullet points.", "Write a short headline for this text.", "List every number mentioned in this text and what it refers to.", "Explain this text to a ten-year-old in two sentences."];
const RECORDS = [
  "Order 4471 was placed by Dana Whitfield on March 3, 2026 for 2 blue backpacks at 39.50 dollars each, shipped to Denver.",
  "Patient intake: Marco Ruiz, age 54, allergic to penicillin, visiting for a sprained left ankle on 2026-05-19.",
  "Flight LX 318 from Zurich to London departs at 07:45 from gate B12 and is operated by an Airbus A320 with 180 seats.",
  "Invoice INV-0092 from Northwind Supplies to Halvorsen Bakery: 40 kg of rye flour, total 86.00 euros, due on 30 June 2026.",
  "The apartment at 12 Elm Street has 3 bedrooms, 2 bathrooms, 94 square metres, rent 1,850 dollars per month, available from August 1.",
  "Job posting: Senior Data Engineer at Larkspur Analytics, remote within Canada, salary 140,000 to 165,000 CAD, requires Python and SQL.",
  "Book: 'The Salt Road' by Ines Carver, published 2019 by Harbor Press, 312 pages, historical fiction set in 14th-century Mali.",
  "Concert: the Velvet Static play the Riverside Arena on 14 September 2026 at 8 pm; tickets cost 55 dollars and doors open at 6:30 pm.",
];
const SCHEMAS = ["Extract the data as a JSON object with keys chosen by you. Output only JSON.", "Return a JSON object with the keys \"who\", \"what\", \"when\" and \"numbers\" (an array). Output only JSON.", "Convert this into JSON with every numeric value as a number type. Output only JSON.", "Return a JSON array of {\"field\": ..., \"value\": ...} pairs for every fact in the text. Output only JSON.", "Return JSON with a one-sentence \"summary\" key and a \"tags\" array of 3 keywords. Output only JSON."];

export function prompts() {
  const out = [];
  const add = (cat, content) => out.push({ id: cat + "-" + String(out.filter((p) => p.cat === cat).length).padStart(3, "0"), cat, messages: [{ role: "user", content }] });
  for (const c of COUNTRIES) add("qa", "What is the capital of " + c + "? Answer in one sentence and add one interesting fact about that city.");
  for (const c of CONCEPTS) add("qa", "Explain " + c + " in two or three sentences.");
  for (const c of CATEGORIES) add("qa", "Name three " + c + " and describe each in one short sentence.");
  for (const l of LANGS) for (const t of TASKS) add("code", "Write a " + l + " function that " + t + ". Reply with only the code.");
  for (const p of PARAS) for (const s of SUMMARY_ASKS) add("summary", s + "\n\n" + p);
  for (const r of RECORDS) for (const s of SCHEMAS) add("json", s + "\n\n" + r);
  return out;
}
if (import.meta.url === "file://" + process.argv[1]) console.log(prompts().length);
