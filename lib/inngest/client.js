import { Inngest } from "inngest";

export const inngest = new Inngest({
  
  id: "major-project", 
  name: "Major Project",
  retryFunction: (attempt) => ({
    delay: Math.pow(2, attempt) * 1000,
    maxAttempts: 2,
  }),
});