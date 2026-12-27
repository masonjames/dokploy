import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { protectedProcedure } from "@/server/api/trpc";

const refuse = (): never => {
	throw new TRPCError({
		code: "NOT_IMPLEMENTED",
		message: "This build of Dokploy does not include this feature",
	});
};

export const unavailableQuery = <T>() =>
	protectedProcedure.input(z.any()).query((): T => refuse());
export const unavailableMutation = <T>() =>
	protectedProcedure.input(z.any()).mutation((): T => refuse());
