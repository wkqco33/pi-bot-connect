/**
 * gRPC server abstraction for the RoboClaw transport.
 *
 * Exposes a clean interface so tests can inject a memory-based fake server
 * without binding real network ports or touching C-bindings.
 */

import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import type { RoboClawChatMessage } from "./normalize.js";

export interface GrpcStreamCall {
	readonly metadata?: Readonly<Record<string, string | string[]>>;
	on(event: "data", listener: (msg: RoboClawChatMessage) => void): this;
	on(event: "end", listener: () => void): this;
	on(event: "error", listener: (err: Error) => void): this;
	write(msg: RoboClawChatMessage): boolean;
	end(): void;
	destroy(error?: Error): void;
}

/** Structural view of the raw `@grpc/grpc-js` duplex stream, kept local. */
export interface GrpcRawCall {
	readonly metadata: { getMap(): Record<string, unknown> };
	on(event: "data", listener: (msg: RoboClawChatMessage) => void): unknown;
	on(event: "end", listener: () => void): unknown;
	on(event: "error", listener: (err: Error) => void): unknown;
	write(msg: RoboClawChatMessage): boolean;
	end(): void;
	destroy(error?: Error): void;
}

/** Converts gRPC metadata values into the string map the transport reads. */
export function metadataToRecord(rawMap: Readonly<Record<string, unknown>>): Record<string, string | string[]> {
	const record: Record<string, string | string[]> = {};
	for (const [key, value] of Object.entries(rawMap)) {
		if (typeof value === "string") {
			record[key] = value;
		} else if (Buffer.isBuffer(value)) {
			record[key] = value.toString("utf8");
		} else if (Array.isArray(value)) {
			const items = value.map((item) =>
				Buffer.isBuffer(item) ? item.toString("utf8") : typeof item === "string" ? item : undefined,
			);
			record[key] = items.filter((item): item is string => item !== undefined);
		}
	}
	return record;
}

/** Adapts a raw gRPC duplex stream to the narrow `GrpcStreamCall` interface. */
export function wrapGrpcStreamCall(call: GrpcRawCall): GrpcStreamCall {
	const wrappedCall: GrpcStreamCall = {
		metadata: metadataToRecord(call.metadata.getMap()),
		on: (
			event: "data" | "end" | "error",
			listener: ((msg: RoboClawChatMessage) => void) | (() => void) | ((err: Error) => void),
		) => {
			if (event === "data") call.on("data", listener as (msg: RoboClawChatMessage) => void);
			else if (event === "end") call.on("end", listener as () => void);
			else call.on("error", listener as (err: Error) => void);
			return wrappedCall;
		},
		write: (msg) => call.write(msg),
		end: () => call.end(),
		destroy: (error) => call.destroy(error),
	};
	return wrappedCall;
}

export interface RoboMessengerHandlers {
	chatStream(call: GrpcStreamCall): void;
}

export interface GrpcServerAdapter {
	start(host: string, port: number, handlers: RoboMessengerHandlers): Promise<number>;
	stop(): Promise<void>;
}

interface ProtoDescriptor {
	robo_claw: {
		RoboMessenger: {
			service: grpc.ServiceDefinition;
		};
	};
}

export class DefaultGrpcServerAdapter implements GrpcServerAdapter {
	private server: grpc.Server | null = null;

	async start(host: string, port: number, handlers: RoboMessengerHandlers): Promise<number> {
		const server = new grpc.Server();
		const protoPath = fileURLToPath(new URL("./proto/messenger.proto", import.meta.url));
		const packageDefinition = protoLoader.loadSync(protoPath, {
			keepCase: true,
			longs: String,
			enums: String,
			defaults: true,
			oneofs: true,
		});
		const proto = grpc.loadPackageDefinition(packageDefinition) as unknown as ProtoDescriptor;

		server.addService(proto.robo_claw.RoboMessenger.service, {
			chatStream: (call: grpc.ServerDuplexStream<RoboClawChatMessage, RoboClawChatMessage>) => {
				handlers.chatStream(wrapGrpcStreamCall(call as unknown as GrpcRawCall));
			},
		});

		const boundPort = await new Promise<number>((resolve, reject) => {
			server.bindAsync(
				`${host}:${port}`,
				grpc.ServerCredentials.createInsecure(),
				(err, actualPort) => {
					if (err) reject(err);
					else resolve(actualPort);
				},
			);
		});

		this.server = server;
		return boundPort;
	}

	async stop(): Promise<void> {
		if (!this.server) return;
		const server = this.server;
		this.server = null;
		await new Promise<void>((resolve) => {
			server.tryShutdown((err) => {
				if (err) {
					server.forceShutdown();
				}
				resolve();
			});
		});
	}
}
