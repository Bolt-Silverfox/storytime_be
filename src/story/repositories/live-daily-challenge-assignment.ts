import { Prisma } from '@prisma/client';

export const liveDailyChallengeAssignment = {
  isDeleted: false,
  OR: [{ completed: true }, { challenge: { isDeleted: false } }],
} satisfies Prisma.DailyChallengeAssignmentWhereInput;
