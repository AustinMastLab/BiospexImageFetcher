// BiospexImageFetcher
import axios from 'axios';
import sharp from 'sharp';
import imageType from 'image-type';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';

// Set explicit region for both clients
const REGION = 'us-east-2';
const s3 = new S3Client({ region: REGION });
const sqs = new SQSClient({ region: REGION });

// Constants from environment or defaults
const ALLOWED_EXTS = ['jpg', 'jpeg', 'png'];
const JPEG_QUALITY = parseInt(process.env.JPEG_QUALITY, 10) || 80;

export const handler = async (event) => {
    const responses = [];

    for (const record of event.Records) {
        let message;
        try {
            message = JSON.parse(record.body);
        } catch (e) {
            console.error("Failed to parse SQS body:", e.message);
            continue;
        }

        const { 
            taskType, 
            accessURI, 
            subjectId, 
            s3Bucket, 
            s3Path, 
            updatesQueueUrl, 
            queueId, 
            fileId,  
            maxWidth, 
            maxHeight 
        } = message;

        try {
            // 1. Download
            const response = await axios.get(encodeURI(accessURI.trim()), {
                responseType: 'arraybuffer',
                timeout: 30000,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/110.0.0.0 Safari/537.36'
                },
                validateStatus: (status) => status === 200
            });

            // 2. Validate Image Type
            const buffer = Buffer.from(response.data);
            const type = await imageType(buffer.subarray(0, 12));
            if (!type || !ALLOWED_EXTS.includes(type.ext)) {
                throw new Error(`Unsupported image type: ${type?.ext || 'unknown'}`);
            }

            // 3. Resize using Sharp
            const processedImage = await sharp(buffer)
                .resize(maxWidth || 1500, maxHeight || 1500, { fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
                .toBuffer();

            // 4. S3 Upload with Metadata for the Processor
            await s3.send(new PutObjectCommand({
                Bucket: s3Bucket,
                Key: s3Path,
                Body: processedImage,
                ContentType: 'image/jpeg',
                Metadata: {
                    'queue-id': String(queueId || ''),
                    'file-id': String(fileId || ''),
                    'subject-id': String(subjectId || ''),
                    'updates-url': updatesQueueUrl
                }
            }));

            // 5. Success Logic
            if (taskType === 'export') {
                await sqs.send(new SendMessageCommand({
                    QueueUrl: updatesQueueUrl,
                    MessageBody: JSON.stringify({
                        queueId: String(queueId || ''),
                        fileId: Number(fileId || 0),
                        subjectId: String(subjectId || ''),
                        status: 'success',
                        function: 'BiospexImageProcess'
                    })
                }));
            }
            // Note: For 'ocr', we stay silent. The S3 trigger handles the next step.

            responses.push({ success: true, subjectId });

        } catch (error) {
            console.error(`Fetcher failed for subject ${subjectId}:`, error.message);

            // Unified failure reporting - ALWAYS notify Laravel if we can't even get the image
            await sqs.send(new SendMessageCommand({
                QueueUrl: updatesQueueUrl,
                MessageBody: JSON.stringify({
                    queueId: String(queueId || ''),
                    fileId: Number(fileId || 0),
                    subjectId: String(subjectId || ''),
                    status: 'failed',
                    error: `Fetcher: ${error.message}`,
                    function: taskType === 'export' ? 'BiospexImageProcess' : 'BiospexOcrProcessor'
                })
            }));

            responses.push({ success: false, subjectId, error: error.message });
        }
    }

    return { 
        statusCode: 200, 
        body: JSON.stringify({ processed: responses }) 
    };
};