import { plainToInstance, Type } from "class-transformer";
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsString,
  Max,
  Min,
  validateSync,
} from "class-validator";

/**
 * env.schema.ts - validate TOÀN BỘ biến môi trường bắt buộc lúc app khởi động
 * (dùng với ConfigModule.forRoot({ validate: validateEnv }) trong app.module.ts).
 *
 * Nguyên tắc: app phải fail-fast lúc `docker compose up` nếu thiếu/sai biến môi
 * trường, KHÔNG được start "ngầm" với secret rỗng hoặc giá trị placeholder.
 */

export enum NodeEnv {
  DEVELOPMENT = "development",
  TEST = "test",
  PRODUCTION = "production",
}

class EnvironmentVariables {
  @IsIn([NodeEnv.DEVELOPMENT, NodeEnv.TEST, NodeEnv.PRODUCTION])
  NODE_ENV: NodeEnv = NodeEnv.DEVELOPMENT;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT: number = 3000;

  @IsString()
  @IsNotEmpty()
  DATABASE_URL!: string;

  @IsString()
  @IsNotEmpty()
  JWT_ACCESS_SECRET!: string;

  // "hạn dùng ngắn-vừa (ví dụ 60 phút — không cần refresh rotation ở Pha 1)" - BR-AUTH #5 bản rút gọn.
  @IsString()
  @IsNotEmpty()
  JWT_ACCESS_TTL = "60m";

  @Type(() => Number)
  @IsInt()
  @Min(4)
  @Max(15)
  BCRYPT_ROUNDS: number = 12;

  // Cách ghi chuyển khoản. "on": một câu SQL ghi 2 số dư, giao dịch và 2 bút
  // toán. "off": ghi theo lô như Bước 02 (3 câu ghi), giữ lại để so sánh.
  @IsIn(["off", "on"])
  TRANSFER_COMPACT_WRITE: "off" | "on" = "on";

  // Giới hạn số chuyển khoản xử lý cùng lúc trong một tiến trình (Bước 08).
  // "off": không giới hạn, khóa dòng trong PostgreSQL tự xếp thứ tự.
  // "global": một hàng đợi theo thứ tự đến cho cả tiến trình.
  // "account": như global, thêm điều kiện yêu cầu cùng ID tài khoản nguồn hoặc
  // cùng số tài khoản nhận chạy lần lượt; yêu cầu độc lập chạy song song.
  @IsIn(["off", "global", "account"])
  TRANSFER_ADMISSION: "off" | "global" | "account" = "off";

  // Số chuyển khoản được chạy cùng lúc khi bật hàng đợi.
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  TRANSFER_ACTIVE_LIMIT: number = 8;

  // Số yêu cầu được chờ. Hàng đợi đầy thì trả 503 TRANSFER_OVERLOADED ngay;
  // 0 nghĩa là từ chối ngay khi hết chỗ chạy.
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1024)
  TRANSFER_QUEUE_LIMIT: number = 128;

  // Thời gian chờ tối đa trong hàng đợi (ms); quá hạn thì trả 503
  // TRANSFER_OVERLOADED. Không tính thời gian chạy transaction.
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(15000)
  TRANSFER_QUEUE_WAIT_MS: number = 3000;
}

export function validateEnv(
  config: Record<string, unknown>,
): EnvironmentVariables {
  const validated = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(validated, { skipMissingProperties: false });

  if (errors.length > 0) {
    const message = errors
      .map(
        (e) =>
          `  - ${e.property}: ${Object.values(e.constraints ?? {}).join(", ")}`,
      )
      .join("\n");
    throw new Error(`Invalid environment variables:\n${message}`);
  }

  return validated;
}
