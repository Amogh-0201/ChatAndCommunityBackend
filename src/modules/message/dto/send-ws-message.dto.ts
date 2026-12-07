import { IsString, IsUUID, Matches, MaxLength, MinLength } from "class-validator";
import { Transform } from 'class-transformer';

const CLIENT_MESSAGE_ID_REGEX = /^[0-9]{13}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export class SendWsMessageDto {

    @IsUUID()
    conversationId: string;

    @IsString()
    @Matches(CLIENT_MESSAGE_ID_REGEX, { 
        message: 'clientMessageId must be in the format <ms-timestamp>-<uuid>' 
    })
    clientMessageId: string;

    @Transform(({value}) => 
        typeof value === 'string' ? value.trim() : value
    )
    @IsString()
    @MinLength(1)
    @MaxLength(2000)
    content: string;
}