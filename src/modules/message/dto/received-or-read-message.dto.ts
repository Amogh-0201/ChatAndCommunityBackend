import { IsUUID } from "class-validator";

export class ReceivedOrReadMessageDto {

    @IsUUID()
    conversationId!: string;

    @IsUUID()
    messageId!: string;
}