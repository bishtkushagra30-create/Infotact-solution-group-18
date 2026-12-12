import crypto from "node:crypto";
import { getUserModel } from "../config/db.js";
import { env } from "../config/env.js";
import { hashPassword } from "./auth.service.js";
import { sendPasswordResetEmail } from "./email.service.js";

const RESET_TOKEN_EXPIRY_MS = 15 * 60 * 1000;

function hashResetToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export async function requestPasswordReset(
  tenantDb,
  organizationId,
  email
) {
  const User = getUserModel(tenantDb);
  const normalizedEmail = String(email).trim().toLowerCase();

  // Diagnostic log: confirms that the service was reached.
  console.info("[PasswordReset] Request received.");

  const user = await User.findOne({
    email: normalizedEmail,
    organizationId,
    isActive: true
  });

  if (!user) {
    console.info("[PasswordReset] Account lookup: NO MATCH.");
    return;
  }

  console.info("[PasswordReset] Account lookup: MATCH.");

  // Generate a cryptographically secure, single-use reset token.
  const resetToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashResetToken(resetToken);
  const expiresAt = new Date(Date.now() + RESET_TOKEN_EXPIRY_MS);

  user.passwordResetTokenHash = tokenHash;
  user.passwordResetExpiresAt = expiresAt;

  await user.save();

  // Build the password reset URL.
  const resetUrl = new URL("/reset-password", env.FRONTEND_URL);
  resetUrl.searchParams.set("token", resetToken);
  resetUrl.searchParams.set("organizationId", organizationId);

  try {
    await sendPasswordResetEmail(
      user.email,
      resetUrl.toString()
    );

    console.info("[PasswordReset] Email sent successfully.");
  } catch (error) {
    // Remove the token if email delivery fails.
    await User.updateOne(
      {
        _id: user._id,
        passwordResetTokenHash: tokenHash
      },
      {
        $unset: {
          passwordResetTokenHash: 1,
          passwordResetExpiresAt: 1
        }
      }
    );

    // Never log the reset token, reset URL, or user's email.
    console.error(
      "[PasswordReset] Email delivery failed.",
      error?.name || "UnknownError",
      error?.statusCode || "No status code"
    );
  }
}

export async function confirmPasswordReset(
  tenantDb,
  organizationId,
  token,
  newPassword
) {
  const User = getUserModel(tenantDb);
  const tokenHash = hashResetToken(token);

  const tokenQuery = {
    organizationId,
    isActive: true,
    passwordResetTokenHash: tokenHash,
    passwordResetExpiresAt: { $gt: new Date() }
  };

  // Check token validity before hashing the new password.
  const matchingUser = await User.findOne(tokenQuery).select("_id");

  if (!matchingUser) {
    return false;
  }

  const passwordHash = await hashPassword(newPassword);

  // Atomic update ensures that the token can only be used once.
  const updatedUser = await User.findOneAndUpdate(
    tokenQuery,
    {
      $set: { passwordHash },
      $unset: {
        passwordResetTokenHash: 1,
        passwordResetExpiresAt: 1
      }
    },
    { new: true }
  );

  return Boolean(updatedUser);
}
