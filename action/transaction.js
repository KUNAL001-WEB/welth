"use server";

import aj from "@/lib/arcjet";
import { db } from "@/lib/prisma";
import { request } from "@arcjet/next";
import { auth } from "@clerk/nextjs/server";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { revalidatePath } from "next/cache";

// Initialize Gemini SDK
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

/**
 * Model configuration for April 2026:
 * gemini-2.5-flash-lite is the stable choice for high-volume extraction.
 * responseMimeType ensures we get clean JSON without markdown formatting.
 */
const model = genAI.getGenerativeModel({
  model: "gemini-2.5-flash-lite",
  generationConfig: {
    responseMimeType: "application/json",
  },
});

const serializeAmount = (obj) => ({
  ...obj,
  amount: obj.amount.toNumber(),
});

/**
 * Helper to calculate next recurring date
 */
function calculateNextRecurringDate(startDate, interval) {
  const date = new Date(startDate);
  switch (interval) {
    case "DAILY": date.setDate(date.getDate() + 1); break;
    case "WEEKLY": date.setDate(date.getDate() + 7); break;
    case "MONTHLY": date.setMonth(date.getMonth() + 1); break;
    case "YEARLY": date.setFullYear(date.getFullYear() + 1); break;
  }
  return date;
}

/**
 * Create a new transaction manually
 */
export async function createTransaction(data) {
  try {
    const { userId } = await auth();
    if (!userId) throw new Error("Unauthorized");

    const arcjetReq = await request();
    const decision = await aj.protect(arcjetReq, { userId, requested: 1 });

    if (decision.isDenied()) {
      if (decision.reason.isRateLimit()) throw new Error("Too many requests. Please try again later.");
      throw new Error("Request blocked by security.");
    }

    const user = await db.user.findUnique({ where: { clerkUserId: userId } });
    if (!user) throw new Error("User not found");

    const account = await db.account.findUnique({
      where: { id: data.accountId, userId: user.id },
    });
    if (!account) throw new Error("Account not found");

    const balanceChange = data.type === "EXPENSE" ? -data.amount : data.amount;
    const newBalance = account.balance.toNumber() + balanceChange;

    const transaction = await db.$transaction(async (tx) => {
      const newTransaction = await tx.transaction.create({
        data: {
          ...data,
          userId: user.id,
          nextRecurringDate: data.isRecurring && data.recurringInterval
            ? calculateNextRecurringDate(data.date, data.recurringInterval)
            : null,
        },
      });

      await tx.account.update({
        where: { id: data.accountId },
        data: { balance: newBalance },
      });

      return newTransaction;
    });

    revalidatePath("/dashboard");
    revalidatePath(`/account/${data.accountId}`);

    return { success: true, data: serializeAmount(transaction) };
  } catch (error) {
    throw new Error(error.message);
  }
}

/**
 * Scan Receipt with Automated Exponential Backoff Retries
 * Handles 503 (Overloaded) and 429 (Rate Limit) errors automatically.
 */
export async function scanReceipt(file) {
  try {
    const arrayBuffer = await file.arrayBuffer();
    const base64String = Buffer.from(arrayBuffer).toString("base64");

    const prompt = `
      Analyze this receipt image and extract the following information in JSON format:
      {
        "amount": number,
        "date": "ISO string",
        "description": "string summary",
        "merchantName": "string",
        "category": "housing" | "transportation" | "groceries" | "utilities" | "entertainment" | "food" | "shopping" | "healthcare" | "education" | "personal" | "travel" | "insurance" | "gifts" | "bills" | "other-expense"
      }
      If not a receipt, return an empty object {}.
    `;

    let result;
    let attempts = 0;
    const maxAttempts = 5;
    let backoffDelay = 1000; // Start with 1 second

    // Retry Loop
    while (attempts < maxAttempts) {
      try {
        result = await model.generateContent([
          { inlineData: { data: base64String, mimeType: file.type } },
          prompt,
        ]);
        break; // Success, exit loop
      } catch (e) {
        attempts++;
        const isRetryable = e.status === 503 || e.status === 429;

        if (isRetryable && attempts < maxAttempts) {
          console.warn(`Gemini API busy (503/429). Retry ${attempts}/${maxAttempts} in ${backoffDelay}ms...`);
          await new Promise(res => setTimeout(res, backoffDelay));
          backoffDelay *= 2; // Wait longer each time: 1s, 2s, 4s, 8s
          continue;
        }
        throw e; // Non-retryable error or exhausted attempts
      }
    }

    const response = await result.response;
    const text = response.text();

    try {
      const data = JSON.parse(text);

      if (!data || Object.keys(data).length === 0) {
        throw new Error("Could not detect receipt data. Please try a clearer photo.");
      }

      return {
        amount: parseFloat(data.amount) || 0,
        date: data.date ? new Date(data.date) : new Date(),
        description: data.description || "",
        category: data.category || "other-expense",
        merchantName: data.merchantName || "",
      };
    } catch (parseError) {
      console.error("JSON Parse Error:", text);
      throw new Error("Failed to interpret AI response.");
    }
  } catch (error) {
    console.error("Scan Receipt Error:", error);

    if (error.status === 503) {
      throw new Error("The AI service is currently at capacity. Please try again in a minute.");
    }

    throw new Error(error.message || "Failed to scan receipt");
  }
}

export async function getTransaction(id) {
  const { userId } = await auth();
  if (!userId) throw new Error("Unauthorized");

  const user = await db.user.findUnique({
    where: { clerkUserId: userId },
  });

  if (!user) throw new Error("User not found");

  const transaction = await db.transaction.findUnique({
    where: {
      id,
      userId: user.id,
    },
  });

  if (!transaction) throw new Error("Transaction not found");

  return serializeAmount(transaction);

}

export async function updateTransaction(id, data) {
  try {
    const { userId } = await auth();
    if (!userId) throw new Error("Unauthorized");

    const user = await db.user.findUnique({
      where: { clerkUserId: userId },
    });

    if (!user) throw new Error("User not found");

    // Get original transaction to calculate balance change
    const originalTransaction = await db.transaction.findUnique({
      where: {
        id,
        userId: user.id,
      },
      include: {
        account: true,
      },
    });

    if (!originalTransaction) throw new Error("Transaction not found");

    // Calculate balance changes
    const oldBalanceChange =
      originalTransaction.type === "EXPENSE"
        ? -originalTransaction.amount.toNumber()
        : originalTransaction.amount.toNumber();

    const newBalanceChange =
      data.type === "EXPENSE" ? -data.amount : data.amount;

    const netBalanceChange = newBalanceChange - oldBalanceChange;

    // Update transaction and account balance in a transaction
    const transaction = await db.$transaction(async (tx) => {
      const updated = await tx.transaction.update({
        where: {
          id,
          userId: user.id,
        },
        data: {
          ...data,
          nextRecurringDate:
            data.isRecurring && data.recurringInterval
              ? calculateNextRecurringDate(data.date, data.recurringInterval)
              : null,
        },
      });

      // Update account balance
      await tx.account.update({
        where: { id: data.accountId },
        data: {
          balance: {
            increment: netBalanceChange,
          },
        },
      });

      return updated;
    });
    revalidatePath("/dashboard");
    revalidatePath(`/account/${data.accountId}`);

    return { success: true, data: serializeAmount(transaction) };
  } catch (error) {
    throw new Error(error.message);
  }
}